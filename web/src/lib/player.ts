// Wraps Spotify's Web Playback SDK so the rest of the app can say "play the first N ms of this song".
// The browser tab becomes a Spotify Connect device named "Songer". Audio streams from Spotify straight
// into this tab; our server only hands out the access token.
//
// Clip timing: a track is "primed" once (started silently, paused, rewound to 0). After that each clip
// is a local resume/pause, which is much faster and steadier than asking the Web API to start playback.

import { api } from './api';

/* ---- minimal SDK typings ---- */
interface SdkTrack {
  id: string | null;
  uri: string;
  linked_from?: { uri: string | null; id: string | null };
}
interface SdkState {
  paused: boolean;
  position: number;
  timestamp: number;
  track_window: { current_track: SdkTrack | null };
}
interface SdkPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener(ev: string, cb: (arg: never) => void): boolean;
  getCurrentState(): Promise<SdkState | null>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(ms: number): Promise<void>;
  setVolume(v: number): Promise<void>;
  getVolume(): Promise<number>;
  activateElement(): Promise<void>;
}
declare global {
  interface Window {
    onSpotifyWebPlaybackSDKReady?: () => void;
    Spotify?: { Player: new (o: { name: string; getOAuthToken: (cb: (t: string) => void) => void; volume: number }) => SdkPlayer };
  }
}

export type PlayerStatus = 'idle' | 'loading' | 'ready' | 'error';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class SongerPlayer {
  status: PlayerStatus = 'idle';
  error: string | null = null;
  private player: SdkPlayer | null = null;
  private deviceId: string | null = null;
  private initPromise: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private stateWaiters = new Set<(s: SdkState) => void>();
  private primedUri: string | null = null;
  /** Every Spotify start/stop/pause runs through this queue, in order, so a "stop" can't land mid-start. */
  private queue: Promise<unknown> = Promise.resolve();
  private preparing = false;
  private priming = false;
  private watchdog = 0;
  private fallbackTimer = 0;
  /** Last real playback position read from Spotify (ms in the song) and when we read it. */
  private lastPos = { pos: 0, at: 0 };
  /** How early to send "pause" so the clip ends on time; learned from how far Spotify overshoots. */
  private stopLead = 60;
  /** Cold starts only: how long this device takes from "play" to real sound, learned from past clips. */
  private startLatency = 900;
  private volume = 0.8;
  private clipTimer = 0;
  private clipSeq = 0;
  /** Set while a clip is audible, for drawing the playhead. */
  private clip: { startedAt: number; lenMs: number; fromMs: number } | null = null;

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.listeners.forEach((f) => f());
  }
  private fail(msg: string) {
    this.status = 'error';
    this.error = msg;
    this.emit();
  }

  /** Load the SDK and connect. Safe to call repeatedly. */
  init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.status = 'loading';
    this.error = null;
    this.emit();
    this.initPromise = new Promise<void>((resolve, reject) => {
      const start = () => {
        const p = new window.Spotify!.Player({
          name: 'Songer',
          volume: this.volume,
          getOAuthToken: (cb) => {
            api.token().then((t) => cb(t.accessToken)).catch(() => this.fail('Your Spotify session expired. Sign in again.'));
          },
        });
        const bad = (msg: string) => () => {
          this.fail(msg);
          this.initPromise = null;
          reject(new Error(msg));
        };
        p.addListener('initialization_error', bad('This browser can\'t play Spotify. Use Chrome, Edge or Firefox on a computer.'));
        p.addListener('authentication_error', bad('Spotify rejected the sign-in. Sign out and sign in again.'));
        p.addListener('account_error', bad('Playing songs needs Spotify Premium on the signed-in account.'));
        // Spotify fires playback_error for transient hiccups (e.g. while a track is still loading) and then recovers.
        // Real failures surface as a rejected playClip(), so this only logs.
        p.addListener('playback_error', ((e: { message?: string }) => console.warn('Spotify playback_error:', e?.message)) as never);
        p.addListener('ready', (async ({ device_id }: { device_id: string }) => {
          this.deviceId = device_id;
          this.primedUri = null;
          // Make this tab the active Spotify device before we report ready; otherwise the first
          // "play on device X" calls come back 404 "Device not found" for a few seconds.
          await this.activateDevice().catch((e) => console.warn('Could not activate the Songer device yet:', e));
          this.status = 'ready';
          this.error = null;
          this.emit();
          this.startWatchdog();
          resolve();
        }) as never);
        p.addListener('not_ready', (() => {
          this.primedUri = null;
          this.deviceId = null;
          this.status = 'loading';
          this.emit();
        }) as never);
        p.addListener('player_state_changed', ((s: SdkState | null) => {
          this.maskMediaSession();
          if (s) this.stateWaiters.forEach((w) => w(s));
        }) as never);
        this.player = p;
        p.connect().then((ok) => {
          if (!ok) bad('Could not connect to Spotify.')();
        });
      };
      if (window.Spotify) start();
      else {
        window.onSpotifyWebPlaybackSDKReady = start;
        const s = document.createElement('script');
        s.src = 'https://sdk.scdn.co/spotify-player.js';
        s.async = true;
        s.onerror = () => {
          this.fail('Could not load the Spotify player. Check your connection.');
          this.initPromise = null;
          reject(new Error('sdk load failed'));
        };
        document.head.appendChild(s);
      }
    });
    return this.initPromise;
  }

  /** Call from a click handler so the browser lets the tab play audio. */
  activate() {
    this.player?.activateElement().catch(() => {});
  }

  /** Hide the song from the OS media popup and lock screen. */
  private maskMediaSession() {
    try {
      if ('mediaSession' in navigator && 'MediaMetadata' in window) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: 'Songer', artist: 'Name that tune' });
      }
    } catch {
      /* not supported */
    }
  }

  private waitForState(pred: (s: SdkState) => boolean, timeoutMs: number): Promise<SdkState | null> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (s: SdkState | null) => {
        if (done) return;
        done = true;
        this.stateWaiters.delete(check);
        clearInterval(poll);
        clearTimeout(timer);
        resolve(s);
      };
      const check = (s: SdkState) => pred(s) && finish(s);
      this.stateWaiters.add(check);
      const poll = setInterval(() => this.player?.getCurrentState().then((s) => s && check(s)), 120);
      const timer = setTimeout(() => finish(null), timeoutMs);
    });
  }

  /**
   * Position right now: Spotify's state is a snapshot (position + when it was taken), so project it forward
   * while playing. Ignored if the snapshot time looks wrong.
   */
  private static livePos(s: SdkState): number {
    const age = Date.now() - s.timestamp;
    return s.paused || !(age >= 0 && age < 5000) ? s.position : s.position + age;
  }

  private static isTrack(s: SdkState, uri: string) {
    const t = s.track_window.current_track;
    return !!t && (t.uri === uri || t.linked_from?.uri === uri);
  }

  private async webApi(method: string, path: string, body?: unknown): Promise<Response> {
    const { accessToken } = await api.token();
    return fetch(`https://api.spotify.com/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  /** Transfer playback to this tab and wait until Spotify's servers list it as a device. */
  private async activateDevice() {
    if (!this.deviceId) return;
    await this.webApi('PUT', '/me/player', { device_ids: [this.deviceId], play: false });
    for (let i = 0; i < 20; i++) {
      const res = await this.webApi('GET', '/me/player/devices');
      if (res.ok) {
        const { devices } = (await res.json()) as { devices: { id: string }[] };
        if (devices.some((d) => d.id === this.deviceId)) return;
      }
      await sleep(200);
    }
  }

  /** Ask Spotify to start `uri` at `fromMs` on this tab, retrying the usual transient failures. */
  private async startOnDevice(uri: string, fromMs: number) {
    let lastErr = '';
    for (let attempt = 0; attempt < 6; attempt++) {
      const res = await this.webApi('PUT', `/me/player/play?device_id=${this.deviceId}`, { uris: [uri], position_ms: fromMs });
      if (res.ok) return;
      lastErr = `Spotify refused to start playback (${res.status}).`;
      if (res.status === 404) await this.activateDevice(); // "Device not found": re-register this tab, then retry at once
      else if (res.status === 429) await sleep(Math.min(Number(res.headers.get('retry-after') || 1), 5) * 1000);
      else if (res.status >= 500) await sleep(400);
      else break; // 401/403 and friends won't fix themselves
    }
    throw new Error(lastErr);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => {}).then(fn);
    this.queue = run;
    return run;
  }

  private async safePause() {
    try {
      await this.player?.pause();
    } catch {
      /* the watchdog retries */
    }
  }

  /**
   * Safety net: whenever Songer means to be silent (no clip, nothing loading), Spotify must not be playing.
   * Catches any leftover race, a pause Spotify dropped, or Spotify's own autoplay, so a full song can never
   * run on by itself.
   */
  private startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = window.setInterval(async () => {
      if (this.clip || this.preparing || this.priming || !this.player) return;
      const st = await this.player.getCurrentState().catch(() => null);
      if (st && !st.paused && !this.clip && !this.preparing && !this.priming) {
        console.warn('Songer: Spotify was playing while it should be silent; pausing.');
        void this.enqueue(() => this.safePause());
      }
    }, 500);
  }

  // Only iPhones/iPads can't be muted by a web page (their media volume is read-only); Android and computers can.
  // Turned off at runtime too if muting turns out not to work on this device.
  private silentPrime = !/iPhone|iPad|iPod/i.test(navigator.userAgent) && !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /**
   * Resolves once the song is really playing: right track, not paused, and the position has moved past
   * `fromMs` (a "playing" event alone can arrive while Spotify is still buffering). Null on timeout.
   */
  private waitAudible(uri: string, fromMs: number, timeoutMs: number, minAdvance = 25): Promise<SdkState | null> {
    return this.waitForState((x) => SongerPlayer.isTrack(x, uri) && !x.paused && SongerPlayer.livePos(x) >= fromMs + minAdvance, timeoutMs);
  }

  /**
   * Computers: start the track at volume 0 and let it actually play a little (so it's loaded and buffered),
   * pause, rewind; every clip after that is an instant local resume. Phones can't change volume from a web
   * page, so a "silent" warm-up would be heard (the old double-play bug): there playClip starts the song
   * directly. Must run inside the queue.
   */
  private async primeNow(uri: string) {
    if (this.primedUri === uri || !this.silentPrime) return;
    await this.init();
    const p = this.player!;
    this.priming = true;
    await p.setVolume(0);
    try {
      // Never play an audible warm-up: if the volume didn't actually go to zero, start clips the direct way instead.
      const vol = await p.getVolume().catch(() => 0);
      if (vol > 0.01) {
        this.silentPrime = false;
        return;
      }
      await this.startOnDevice(uri, 0);
      const playing = await this.waitAudible(uri, 0, 6000, 200);
      await this.safePause();
      await p.seek(0);
      await this.waitForState((x) => SongerPlayer.isTrack(x, uri) && x.paused && x.position < 250, 1500);
      // Only trust the warm-up if the song really played; otherwise playClip starts it the direct way.
      this.primedUri = playing ? uri : null;
    } finally {
      await p.setVolume(this.volume);
      this.priming = false;
    }
  }

  /** Get the next song ready ahead of time (silent; computers only). */
  preload(uri: string) {
    if (this.clip || this.preparing) return Promise.resolve(); // don't interrupt something audible
    return this.enqueue(() => this.primeNow(uri)).catch(() => {});
  }

  /** True while a song is being loaded before its clip starts (for a "Loading song…" hint). */
  isPreparing() {
    return this.preparing;
  }

  /**
   * Play `lenMs` of a song starting at `fromMs` (0 = the very start). Resolves when the clip ends or is stopped.
   * Timing follows Spotify's real playback position, not a timer: the clip counts from the moment the song is
   * actually moving, and stops when the position reaches the end of the clip (minus the learned pause delay).
   * If the song doesn't start, it's restarted automatically instead of staying silent.
   */
  async playClip(uri: string, lenMs: number, fromMs = 0): Promise<void> {
    const seq = ++this.clipSeq;
    this.clearTimers();
    this.clip = null;
    this.preparing = true;
    this.emit();
    let started: SdkState | 'cancelled';
    // Set when the song had to be started "cold" (no silent warm-up): Spotify's "it's playing" report can then
    // arrive well after the sound did, so the clip also gets a deadline based on this device's usual start time.
    let cold: { sentAt: number } | null = null;
    try {
      // Queued behind any pending stop/pause, so those finish before this song starts.
      started = await this.enqueue(async () => {
        if (seq !== this.clipSeq) return 'cancelled' as const;
        await this.init();
        const p = this.player!;
        if (this.primedUri !== uri) await this.primeNow(uri); // computers: silent warm-up
        if (seq !== this.clipSeq) return 'cancelled' as const;
        let st: SdkState | null = null;
        cold = null;
        if (this.primedUri === uri) {
          await p.setVolume(this.volume);
          await p.seek(fromMs);
          await p.resume();
          st = await this.waitAudible(uri, fromMs, 2000);
        }
        // Not warmed up (phones), or the resume didn't take: have Spotify start it right at fromMs. Twice if needed.
        for (let attempt = 0; !st && attempt < 2 && seq === this.clipSeq; attempt++) {
          cold = { sentAt: performance.now() };
          await this.startOnDevice(uri, fromMs);
          this.primedUri = uri;
          st = await this.waitAudible(uri, fromMs, 4000);
        }
        if (seq !== this.clipSeq) {
          await this.safePause(); // cancelled while starting: silence it before anything newer runs
          return 'cancelled' as const;
        }
        if (!st) {
          await this.safePause();
          throw new Error("Spotify didn't start the song. Press play to try again.");
        }
        return st;
      });
    } finally {
      if (seq === this.clipSeq) {
        this.preparing = false;
        this.emit();
      }
    }
    if (started === 'cancelled' || seq !== this.clipSeq) return;

    this.lastPos = { pos: SongerPlayer.livePos(started), at: performance.now() };
    this.clip = { startedAt: performance.now(), lenMs, fromMs };
    this.emit();
    const target = fromMs + lenMs;
    const p = this.player!;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.clearTimers();
        if (seq === this.clipSeq) {
          this.clip = null;
          this.emit();
          const pauseSentAt = performance.now();
          void this.enqueue(async () => {
            await this.safePause();
            // Learn from where Spotify really stopped (short clips only).
            if (lenMs <= 15000) {
              const after = await p.getCurrentState().catch(() => null);
              if (after && SongerPlayer.isTrack(after, uri)) {
                const overshoot = after.position - target;
                // How far past the end it went: pause that much earlier next time.
                if (Math.abs(overshoot) < 600) this.stopLead = Math.min(250, Math.max(0, this.stopLead + overshoot * 0.4));
                // Cold start: time from "play" to real sound = time we waited minus what actually played.
                if (cold) {
                  const latency = pauseSentAt - cold.sentAt - (after.position - fromMs);
                  if (latency > 0 && latency < 6000) this.startLatency = this.startLatency * 0.5 + latency * 0.5;
                }
              }
            }
            await p.seek(0).catch(() => {});
          });
        }
        resolve();
      };
      const tick = async () => {
        if (done) return;
        if (seq !== this.clipSeq) return finish();
        const cur = await p.getCurrentState().catch(() => null);
        if (cur && SongerPlayer.isTrack(cur, uri)) this.lastPos = { pos: SongerPlayer.livePos(cur), at: performance.now() };
        const pos = this.position() ?? target;
        const left = target - this.stopLead - pos;
        if (left <= 0) return finish();
        // Check often near the end, rarely during a long reveal.
        this.clipTimer = window.setTimeout(tick, Math.min(1000, Math.max(20, left - 40)));
      };
      // Safety net in case position updates stop arriving. For a cold start it's tighter: stop when the clip
      // should be over given this device's usual start time, even if Spotify's position report is running late.
      const deadline = cold && lenMs <= 15000 ? Math.max(60, cold.sentAt + this.startLatency + lenMs + 120 - performance.now()) : lenMs + 2000;
      this.fallbackTimer = window.setTimeout(finish, deadline);
      void tick();
    });
  }

  private clearTimers() {
    window.clearTimeout(this.clipTimer);
    window.clearTimeout(this.fallbackTimer);
  }

  /** Pause where we are (no rewind). Returns the position in ms, to resume with playClip(uri, rest, position). */
  async pause(): Promise<number | null> {
    const pos = this.position();
    this.clipSeq++;
    this.clearTimers();
    this.clip = null;
    this.preparing = false;
    this.emit();
    await this.enqueue(() => this.safePause());
    return pos;
  }

  /** Stop and rewind. Always pauses Spotify, even if a song was still starting. */
  async stop() {
    this.clipSeq++;
    this.clearTimers();
    this.clip = null;
    this.preparing = false;
    this.emit();
    await this.enqueue(async () => {
      await this.safePause();
      await this.player?.seek(0).catch(() => {});
    });
  }

  /** Position in ms inside the song while a clip plays, else null. */
  position(): number | null {
    if (!this.clip) return null;
    const est = this.lastPos.pos + (performance.now() - this.lastPos.at);
    return Math.min(this.clip.fromMs + this.clip.lenMs, Math.max(this.clip.fromMs, est));
  }

  isPlaying() {
    return !!this.clip;
  }
}

export const player = new SongerPlayer();
