import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Server, Socket } from 'socket.io';
import { config } from './config.js';
import { userIdFromCookieHeader } from './auth.js';
import {
  ARTIST_POINTS, GET_READY_MS, MAX_STAGE, PARTY_POINTS, STAGES_MS, WRONG_PENALTY,
  type Ack, type HostAction, type PartyCue, type PartyPhase, type PartyState, type PartyTeam, type Track,
} from '../shared/types.js';

// Rooms live in memory: a party lasts one evening and nothing here needs to survive a restart.

interface Player {
  /** Secret: only that phone knows it, and uses it to take its seat back after a reconnect. */
  key: string;
  /** What everyone else sees in the party state. */
  pub: string;
  name: string;
  teamId: string;
  socketId: string | null;
  ip: string;
  /** When the phone dropped off (null while connected). */
  offAt: number | null;
}

interface Judge {
  id: string;
  name: string;
  socketId: string | null;
  ip: string;
}

interface Room {
  code: string;
  judge: Judge | null;
  hostUserId: string;
  /** Address the party was opened from: guests on the same Wi-Fi share it. */
  hostIp: string;
  /** Only in the TV's QR code: being the judge takes scanning it, a guessed room code isn't enough. */
  judgeKey: string;
  /** Sockets and (outside) addresses the host removed as judge: they don't get the seat again. */
  noJudge: Set<string>;
  packLabel: string;
  tracks: Track[];
  teams: PartyTeam[];
  players: Map<string, Player>;
  phase: PartyPhase;
  songIndex: number;
  stage: number;
  buzz: PartyState['buzz'];
  last: PartyState['last'];
  toast: string | null;
  fastestBuzz: PartyState['fastestBuzz'];
  roundStartedAt: number;
  touchedAt: number;
  /** Pending "Get ready" timer for the current round. */
  readyTimer: ReturnType<typeof setTimeout> | null;
}

const rooms = new Map<string, Room>();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O

function newCode(): string {
  for (;;) {
    const code = Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
    if (!rooms.has(code)) return code;
  }
}

/* ---------- limits (generous: a whole party is often behind one home address) ---------- */

const MAX_PLAYERS = 60; // seats per party
const SEATS_PER_OUTSIDE_IP = 40; // connected phones one address may have in a party, unless it's the host's own address
const OFFLINE_PRUNE_MS = 30 * 60_000; // a phone gone this long loses its seat (it just joins again)
const MSG_RATE = 20; // events per second per socket...
const MSG_BURST = 60; // ...and how many may come at once
const SOCKETS_PER_IP = 80;
const MISSES_PER_IP = 150; // different wrong party codes per address per minute: no guessing codes
const MISS_WINDOW_MS = 60_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const clean = (s: unknown, max: number) => (typeof s === 'string' || typeof s === 'number' ? String(s) : '').replace(/\s+/g, ' ').trim().slice(0, max);
const newId = (bytes = 8) => crypto.randomBytes(bytes).toString('base64url');
const sameKey = (a: unknown, b: string) => {
  if (typeof a !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Tracks come from the signed-in host's browser; still, keep only well-formed ones (they're shown on every phone). */
function cleanTrack(t: unknown): Track | null {
  if (!isObj(t)) return null;
  const uri = str(t.uri, 100);
  const title = str(t.title, 300);
  if (!/^spotify:track:[A-Za-z0-9]+$/.test(uri) || !title) return null;
  return {
    id: str(t.id, 64),
    uri,
    title,
    artists: str(t.artists, 500),
    artistIds: Array.isArray(t.artistIds) ? t.artistIds.filter((x): x is string => typeof x === 'string').slice(0, 20).map((x) => x.slice(0, 64)) : [],
    album: str(t.album, 300),
    year: typeof t.year === 'number' && Number.isFinite(t.year) ? t.year : null,
    image: typeof t.image === 'string' && t.image.startsWith('https://') ? t.image.slice(0, 500) : null,
    durationMs: typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) ? Math.max(0, t.durationMs) : 0,
  };
}

const HOST_ACTIONS = new Set(['start', 'longer', 'replay', 'skip', 'judge', 'next', 'rematch', 'removeJudge', 'end']);
const VERDICTS = new Set(['song', 'artist', 'wrong']);
function cleanAction(a: unknown): HostAction | null {
  if (!isObj(a) || typeof a.type !== 'string' || !HOST_ACTIONS.has(a.type)) return null;
  if (a.type === 'judge' && (typeof a.verdict !== 'string' || !VERDICTS.has(a.verdict))) return null;
  return a as HostAction;
}

/** Behind the Cloudflare tunnel every socket comes from the proxy; Cloudflare's header carries the real address. */
const ipOf = (socket: Socket) => String(socket.handshake.headers['cf-connecting-ip'] || socket.handshake.address || '');
const socketsPerIp = new Map<string, number>();
const missesPerIp = new Map<string, Map<string, number>>();
/**
 * True once this address has asked for too many *different* parties that don't exist; `wrongCode` counts one more.
 * Different, because someone guessing codes varies them, while phones left over from a party that ended keep
 * asking for the same one (a whole house of them, behind one address) and must not lock the next party out.
 */
function tooManyMisses(ip: string, wrongCode?: string): boolean {
  const now = Date.now();
  const recent = missesPerIp.get(ip) ?? new Map<string, number>();
  for (const [code, at] of recent) if (now - at >= MISS_WINDOW_MS) recent.delete(code);
  if (wrongCode !== undefined) recent.set(wrongCode, now);
  if (recent.size) missesPerIp.set(ip, recent);
  else missesPerIp.delete(ip);
  return recent.size > MISSES_PER_IP;
}

/**
 * Socket.IO `allowRequest`: only pages of this site may open the socket. The session cookie is SameSite=Lax,
 * which still rides along from other subdomains of the same site, so a page there could otherwise act as the host.
 * A request with no Origin isn't a browser page (no borrowed cookies); same host covers local dev and LAN use.
 */
export function allowSocketRequest(req: IncomingMessage, cb: (err: string | null | undefined, ok: boolean) => void) {
  const origin = req.headers.origin;
  if (!origin) return cb(null, true);
  let ok = false;
  try {
    const o = new URL(origin);
    ok = o.host === req.headers.host || [config.publicUrl, config.joinBaseUrl].some((u) => new URL(u).origin === o.origin);
  } catch {
    /* malformed Origin: refuse */
  }
  cb(null, ok);
}
const shuffle = <T>(a: T[]) => {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
};

/** Phones that left long ago give their seats back. True if anyone was removed. */
function prune(r: Room): boolean {
  const cutoff = Date.now() - OFFLINE_PRUNE_MS;
  let changed = false;
  for (const [key, p] of r.players) {
    if (!p.socketId && p.offAt !== null && p.offAt < cutoff) changed = r.players.delete(key) || changed;
  }
  return changed;
}

/** A full party makes room by letting go of whoever has been offline longest. False if everyone is connected. */
function evictOffline(r: Room): boolean {
  let oldest: Player | null = null;
  for (const p of r.players.values()) if (!p.socketId && (!oldest || (p.offAt ?? 0) < (oldest.offAt ?? 0))) oldest = p;
  return !!oldest && r.players.delete(oldest.key);
}

export function attachParty(io: Server) {
  const hostChannel = (code: string) => `host:${code}`;
  const playerChannel = (code: string) => `players:${code}`;
  // Host remotes see what the TV sees (including the answer) but don't get audio cues.
  const remoteChannel = (code: string) => `remote:${code}`;

  function stateFor(r: Room, forHost: boolean): PartyState {
    const song = r.tracks[r.songIndex] ?? null;
    const showSong = forHost ? r.phase !== 'lobby' : r.phase === 'reveal';
    return {
      code: r.code,
      joinUrl: `${config.joinBaseUrl}/play/${r.code}`,
      // The TV's QR also carries the judge key (after the #, so it never reaches a server log).
      ...(forHost ? { joinQrUrl: `${config.joinBaseUrl}/play/${r.code}#j=${r.judgeKey}` } : {}),
      phase: r.phase,
      packLabel: r.packLabel,
      teams: r.teams.map((t) => ({
        ...t,
        members: [...r.players.values()]
          .filter((p) => p.teamId === t.id)
          .map((p) => ({ id: p.pub, name: p.name, connected: !!p.socketId })), // never p.key: that's the phone's own secret
      })),
      songIndex: r.songIndex,
      songCount: r.tracks.length,
      stage: r.stage,
      buzz: r.buzz,
      last: r.last,
      song: showSong ? song : null,
      toast: r.toast,
      fastestBuzz: r.fastestBuzz,
      getReady: !!r.readyTimer,
      judge: r.judge ? { name: r.judge.name, connected: !!r.judge.socketId } : null,
    };
  }

  function broadcast(r: Room) {
    r.touchedAt = Date.now();
    io.to(hostChannel(r.code)).to(remoteChannel(r.code)).emit('party:state', stateFor(r, true));
    io.to(playerChannel(r.code)).emit('party:state', stateFor(r, false));
  }

  // Drop rooms nobody has touched for 8 hours; tidy seats and counters.
  setInterval(() => {
    const cutoff = Date.now() - 8 * 3600_000;
    for (const [code, r] of rooms) {
      if (r.touchedAt < cutoff) rooms.delete(code);
      else if (prune(r)) {
        const touched = r.touchedAt;
        broadcast(r);
        r.touchedAt = touched; // housekeeping doesn't keep a party alive
      }
    }
    for (const ip of [...missesPerIp.keys()]) tooManyMisses(ip);
  }, 600_000).unref();

  const cue = (r: Room, c: PartyCue) => io.to(hostChannel(r.code)).emit('party:cue', c);
  const current = (r: Room) => r.tracks[r.songIndex];

  function clearReady(r: Room) {
    if (r.readyTimer) clearTimeout(r.readyTimer);
    r.readyTimer = null;
  }

  /** New song: a short "Get ready" while the TV loads it silently, then the first 0.5s clip from 0:00. */
  function beginRound(r: Room) {
    clearReady(r);
    Object.assign(r, { phase: 'round', stage: 0, buzz: null, last: null, toast: null });
    const song = current(r);
    cue(r, { kind: 'load', uri: song.uri });
    r.readyTimer = setTimeout(() => {
      r.readyTimer = null;
      if (!rooms.has(r.code) || r.phase !== 'round' || current(r) !== song) return;
      r.roundStartedAt = Date.now();
      broadcast(r);
      cue(r, { kind: 'clip', uri: song.uri, ms: STAGES_MS[0] });
    }, GET_READY_MS);
    broadcast(r);
  }

  function reveal(r: Room, teamId: string | null, points: number, artistOnly = false) {
    Object.assign(r, { phase: 'reveal', buzz: null, toast: null, last: { teamId, points, artistOnly } });
    broadcast(r);
    cue(r, { kind: 'reveal', uri: current(r).uri, ms: current(r).durationMs });
  }

  function hostAction(r: Room, a: HostAction) {
    const team = (id: string | undefined) => r.teams.find((t) => t.id === id);
    switch (a.type) {
      case 'start':
        if (r.phase === 'lobby') {
          r.songIndex = 0;
          beginRound(r);
        }
        return;
      case 'longer':
        if (r.phase !== 'round' || r.readyTimer) return;
        if (r.stage >= MAX_STAGE) return reveal(r, null, 0);
        r.stage++;
        r.toast = null;
        broadcast(r);
        return cue(r, { kind: 'clip', uri: current(r).uri, ms: STAGES_MS[r.stage] });
      case 'replay':
        if (r.phase === 'round' && !r.readyTimer) cue(r, { kind: 'clip', uri: current(r).uri, ms: STAGES_MS[r.stage] });
        return;
      case 'skip':
        clearReady(r);
        if (r.phase === 'round' || r.phase === 'buzzed') reveal(r, null, 0);
        return;
      case 'judge': {
        if (r.phase !== 'buzzed' || !r.buzz) return;
        const t = team(r.buzz.teamId);
        if (!t) return;
        if (a.verdict === 'song') {
          const pts = PARTY_POINTS[r.stage];
          t.score += pts;
          return reveal(r, t.id, pts);
        }
        if (a.verdict === 'artist') {
          t.score += ARTIST_POINTS;
          return reveal(r, t.id, ARTIST_POINTS, true);
        }
        // Wrong: a point off, and everyone (them included) can buzz again.
        t.score -= WRONG_PENALTY;
        r.buzz = null;
        r.phase = 'round';
        r.toast = `${t.name} −${WRONG_PENALTY}. Keep guessing, anyone can buzz!`;
        return broadcast(r);
      }
      case 'next':
        if (r.phase !== 'reveal') return;
        cue(r, { kind: 'stop' });
        if (r.songIndex + 1 < r.tracks.length) {
          r.songIndex++;
          return beginRound(r);
        }
        r.phase = 'final';
        return broadcast(r);
      case 'rematch':
        if (r.phase !== 'final') return;
        r.teams.forEach((t) => (t.score = 0));
        r.tracks = shuffle(r.tracks);
        r.songIndex = 0;
        r.fastestBuzz = null;
        return beginRound(r);
      case 'removeJudge':
        if (r.judge) {
          // They don't get the seat back: not that phone's connection, nor (unless it's the host's own Wi-Fi) its address.
          if (r.judge.socketId) r.noJudge.add(r.judge.socketId);
          if (r.judge.ip && r.judge.ip !== r.hostIp) r.noJudge.add(r.judge.ip);
        }
        if (r.judge?.socketId) {
          io.to(r.judge.socketId).emit('party:judgeRemoved');
          io.sockets.sockets.get(r.judge.socketId)?.leave(remoteChannel(r.code));
        }
        r.judge = null;
        // A new key: the removed phone still has the old one in its address bar. The TV's QR follows (joinQrUrl).
        r.judgeKey = newId(9);
        return broadcast(r);
      case 'end':
        return endRoom(r);
    }
  }

  /** The party is over: silence the TV, tell every phone, forget the room. */
  function endRoom(r: Room) {
    clearReady(r);
    cue(r, { kind: 'stop' });
    io.to(playerChannel(r.code)).to(remoteChannel(r.code)).emit('party:ended');
    io.in([hostChannel(r.code), playerChannel(r.code), remoteChannel(r.code)]).socketsLeave([hostChannel(r.code), playerChannel(r.code), remoteChannel(r.code)]);
    rooms.delete(r.code);
  }

  io.on('connection', (socket: Socket) => {
    const ip = ipOf(socket);
    socketsPerIp.set(ip, (socketsPerIp.get(ip) ?? 0) + 1);
    socket.on('disconnect', () => {
      const n = (socketsPerIp.get(ip) ?? 1) - 1;
      if (n > 0) socketsPerIp.set(ip, n);
      else socketsPerIp.delete(ip);
    });
    if ((socketsPerIp.get(ip) ?? 0) > SOCKETS_PER_IP) return void socket.disconnect(true);

    const userId = userIdFromCookieHeader(socket.handshake.headers.cookie);
    if (userId) socket.join(`user:${userId}`); // lets a host's phone remote follow new parties

    /*
     * Every event goes through here. Anyone can reach this socket, so: the payload is always an object, the ack is
     * always callable (a client that sends none must not crash the server), a flood is dropped, and a bug in one
     * handler is logged instead of taking every party down.
     */
    let budget = MSG_BURST;
    let budgetAt = Date.now();
    let dropped = 0;
    const on = <T>(event: string, fn: (p: Obj, ack: Ack<T>) => void) => {
      socket.on(event, (...args: unknown[]) => {
        const last = args[args.length - 1];
        const ack: Ack<T> = typeof last === 'function' ? (last as Ack<T>) : () => {};
        const now = Date.now();
        budget = Math.min(MSG_BURST, budget + ((now - budgetAt) * MSG_RATE) / 1000);
        budgetAt = now;
        if (budget < 1) {
          if (++dropped > 300) socket.disconnect(true);
          return ack({ ok: false, error: 'Too many requests. Slow down.' });
        }
        budget--;
        try {
          fn(isObj(args[0]) ? args[0] : {}, ack);
        } catch (e) {
          console.error(`party ${event} failed:`, e);
          try {
            ack({ ok: false, error: 'Something went wrong.' });
          } catch {
            /* the ack itself is broken: nothing more to do */
          }
        }
      });
    };

    /* ----- host (the laptop on the TV; must be signed in) ----- */

    on<PartyState>('host:create', (p, ack) => {
      if (!userId) return ack({ ok: false, error: 'Sign in with Spotify first.' });
      const tracks = (Array.isArray(p.tracks) ? p.tracks : []).slice(0, 200).map(cleanTrack).filter((t): t is Track => !!t).slice(0, 50);
      const teams = (Array.isArray(p.teams) ? p.teams : []).filter(isObj).slice(0, 4);
      if (!tracks.length) return ack({ ok: false, error: 'No songs to play.' });
      if (teams.length < 2) return ack({ ok: false, error: 'Add at least two teams.' });
      for (const old of [...rooms.values()]) if (old.hostUserId === userId) endRoom(old); // one party per host: the old one's phones are told it ended
      const r: Room = {
        code: newCode(),
        hostUserId: userId,
        hostIp: ip,
        judgeKey: newId(9),
        noJudge: new Set(),
        packLabel: clean(p.packLabel, 60) || 'Mixed',
        tracks,
        teams: teams.map((t, i) => ({ id: `t${i + 1}`, name: clean(t.name, 24) || `Team ${i + 1}`, color: clean(t.color, 32), score: 0, members: [] })),
        players: new Map(),
        judge: null,
        readyTimer: null,
        phase: 'lobby',
        songIndex: 0,
        stage: 0,
        buzz: null,
        last: null,
        toast: null,
        fastestBuzz: null,
        roundStartedAt: 0,
        touchedAt: Date.now(),
      };
      rooms.set(r.code, r);
      socket.join(hostChannel(r.code));
      io.to(`user:${userId}`).emit('party:new');
      ack({ ok: true, data: stateFor(r, true) });
    });

    on<PartyState>('host:resume', (p, ack) => {
      const r = rooms.get(clean(p.code, 4).toUpperCase());
      if (!r || !userId || r.hostUserId !== userId) return ack({ ok: false, error: 'That party has ended.' });
      socket.join(hostChannel(r.code));
      ack({ ok: true, data: stateFor(r, true) });
    });

    /** The host's phone remote: find this host's running party without knowing the code. */
    on<PartyState | null>('host:current', (_p, ack) => {
      if (!userId) return ack({ ok: false, error: 'Sign in first.' });
      const r = [...rooms.values()].find((x) => x.hostUserId === userId);
      if (!r) return ack({ ok: true, data: null });
      socket.join(remoteChannel(r.code));
      ack({ ok: true, data: stateFor(r, true) });
    });

    on('host:action', (p) => {
      const r = rooms.get(clean(p.code, 4).toUpperCase());
      const action = cleanAction(p.action);
      if (!r || !userId || r.hostUserId !== userId || !action) return;
      hostAction(r, action);
    });

    /* ----- players (phones; no account) ----- */

    let joined: { room: Room; player: Player } | null = null;
    let judging: { room: Room; judge: Judge } | null = null;

    /** One seat per connection: taking another (a new name slot, another party, the judge's chair) frees the old one. */
    const leaveSeats = (keep?: Player) => {
      if (joined && joined.player !== keep) {
        const { room: r, player } = joined;
        joined = null;
        if (player.socketId === socket.id && r.players.get(player.key) === player) {
          r.players.delete(player.key);
          socket.leave(playerChannel(r.code));
          if (rooms.get(r.code) === r) broadcast(r);
        }
      }
      if (judging) {
        const { room: r, judge } = judging;
        judging = null;
        socket.leave(remoteChannel(r.code));
        if (r.judge === judge && judge.socketId === socket.id) {
          r.judge = null;
          if (rooms.get(r.code) === r) broadcast(r);
        }
      }
    };

    /** The party for a code a phone sent, or null (after telling the phone why). Wrong codes are counted per address. */
    const findRoom = (p: Obj, ack: Ack<never>): Room | null => {
      if (tooManyMisses(ip)) {
        ack({ ok: false, error: 'Too many wrong codes. Wait a minute and try again.' });
        return null;
      }
      const code = clean(p.code, 4).toUpperCase();
      const r = rooms.get(code);
      if (r) return r;
      tooManyMisses(ip, code);
      ack({ ok: false, error: 'No party with that code. Check the code on the TV.' });
      return null;
    };

    on<PartyState>('party:peek', (p, ack) => {
      const r = findRoom(p, ack);
      if (r) ack({ ok: true, data: stateFor(r, false) });
    });

    on<{ playerId: string; state: PartyState }>('player:join', (p, ack) => {
      const r = findRoom(p, ack);
      if (!r) return;
      const name = clean(p.name, 20);
      if (!name) return ack({ ok: false, error: 'Type your name.' });
      const playerId = str(p.playerId, 64);
      if (p.role === 'judge') {
        // One judge per party; the same phone (same playerId) can always reclaim the seat after a reconnect.
        const mine = !!r.judge && !!playerId && r.judge.id === playerId;
        if (!mine) {
          if (r.judge?.socketId) return ack({ ok: false, error: `${r.judge.name} is already the judge.` });
          if (r.noJudge.has(socket.id) || r.noJudge.has(ip)) return ack({ ok: false, error: 'The host removed you as judge. Join a team instead.' });
          // The judge sees every answer and runs the game: that takes the QR on the TV, not just a room code.
          if (!sameKey(p.judgeKey, r.judgeKey)) return ack({ ok: false, error: 'Scan the QR code on the TV to be the judge.' });
        }
        const judge: Judge = { id: mine ? r.judge!.id : newId(), name, socketId: socket.id, ip };
        leaveSeats();
        r.judge = judge;
        judging = { room: r, judge };
        socket.join(remoteChannel(r.code));
        broadcast(r);
        return ack({ ok: true, data: { playerId: judge.id, state: stateFor(r, true) } });
      }
      const teamId = str(p.teamId, 8);
      if (!r.teams.some((t) => t.id === teamId)) return ack({ ok: false, error: 'Pick a team.' });
      let player = playerId ? r.players.get(playerId) : undefined;
      if (!player && joined?.room === r && r.players.get(joined.player.key) === joined.player) player = joined.player; // same phone, same seat
      if (player) {
        // The same phone on a newer connection (a second tab, usually): the older one is told its buzzer is dead.
        if (player.socketId && player.socketId !== socket.id) io.to(player.socketId).emit('party:replaced');
        Object.assign(player, { name, teamId, socketId: socket.id, ip, offAt: null });
      } else {
        prune(r);
        if (ip !== r.hostIp) {
          // Only phones that are connected count against an address; its seats that went offline make way instead.
          const mine = [...r.players.values()].filter((x) => x.ip === ip);
          if (mine.filter((x) => x.socketId).length >= SEATS_PER_OUTSIDE_IP) return ack({ ok: false, error: 'Too many phones have joined from your network.' });
          if (mine.length >= SEATS_PER_OUTSIDE_IP) {
            const ghost = mine.filter((x) => !x.socketId).sort((a, b) => (a.offAt ?? 0) - (b.offAt ?? 0))[0];
            r.players.delete(ghost.key);
          }
        }
        if (r.players.size >= MAX_PLAYERS && !evictOffline(r)) return ack({ ok: false, error: 'This party is full.' });
        player = { key: newId(12), pub: newId(6), name, teamId, socketId: socket.id, ip, offAt: null };
      }
      leaveSeats(player);
      r.players.set(player.key, player);
      joined = { room: r, player };
      socket.join(playerChannel(r.code));
      broadcast(r);
      ack({ ok: true, data: { playerId: player.key, state: stateFor(r, false) } });
    });

    on('judge:action', (p) => {
      const action = cleanAction(p);
      if (!judging || !action) return;
      const { room: r, judge } = judging;
      if (rooms.get(r.code) !== r || r.judge?.id !== judge.id || action.type === 'end') return;
      hostAction(r, action);
    });

    on('player:buzz', () => {
      if (!joined) return;
      const { room: r, player } = joined;
      const t = r.teams.find((x) => x.id === player.teamId);
      // no buzzing before the clip, from a seat that's gone, or from a connection that no longer holds the seat
      if (rooms.get(r.code) !== r || r.players.get(player.key) !== player || player.socketId !== socket.id) return;
      if (r.phase !== 'round' || r.readyTimer || !t) return;
      const seconds = Math.round((Date.now() - r.roundStartedAt) / 100) / 10;
      r.phase = 'buzzed';
      r.toast = null;
      r.buzz = { teamId: t.id, playerName: player.name, seconds };
      if (!r.fastestBuzz || seconds < r.fastestBuzz.seconds) r.fastestBuzz = { playerName: player.name, teamId: t.id, seconds };
      cue(r, { kind: 'stop' });
      broadcast(r);
    });

    socket.on('disconnect', () => {
      if (judging && judging.room.judge?.id === judging.judge.id && judging.judge.socketId === socket.id) {
        judging.judge.socketId = null;
        if (rooms.get(judging.room.code) === judging.room) broadcast(judging.room);
      }
      if (!joined) return;
      if (joined.player.socketId === socket.id) Object.assign(joined.player, { socketId: null, offAt: Date.now() });
      if (rooms.get(joined.room.code) === joined.room) broadcast(joined.room);
    });
  });
}
