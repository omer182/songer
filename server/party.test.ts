import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import type { PartyCue, PartyState, Track } from '../shared/types.js';

// Exercises a whole party over real sockets: host creates, phones join, buzz, judge, reveal, next, final.

process.env.SESSION_SECRET = 'test-secret';
process.env.TOKEN_ENC_KEY = 'test-key';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'songer-test-'));
process.env.JOIN_BASE_URL = 'http://192.168.1.20:5173';
const READY = 2500; // GET_READY_MS

const track = (n: number): Track => ({
  id: `t${n}`, uri: `spotify:track:t${n}`, title: `Song ${n}`, artists: 'Band', album: 'Album', year: 2000, image: null, durationMs: 200000,
});

let url = '';
let hostCookie = '';
let server: http.Server;
const sockets: Socket[] = [];

beforeAll(async () => {
  const { db } = await import('./db.js');
  const { signValue, SESSION_COOKIE } = await import('./auth.js');
  const { allowSocketRequest, attachParty } = await import('./party.js');
  db.prepare("INSERT INTO users (id, name, refresh_token_enc, created_at) VALUES ('omer', 'Omer', 'x', 0)").run();
  db.prepare("INSERT INTO sessions (id, user_id, created_at) VALUES ('sid1', 'omer', ?)").run(Date.now());
  hostCookie = `${SESSION_COOKIE}=${encodeURIComponent(signValue('sid1'))}`;
  server = http.createServer();
  attachParty(new Server(server, { allowRequest: allowSocketRequest }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  sockets.forEach((s) => s.disconnect());
  server?.close();
});

function client(cookie?: string, origin?: string, ip?: string): Promise<Socket> {
  const headers = { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(ip ? { 'cf-connecting-ip': ip } : {}) };
  const s = connect(url, { transports: ['websocket'], reconnection: false, extraHeaders: headers });
  sockets.push(s);
  return new Promise((r, rej) => {
    s.on('connect', () => r(s));
    s.on('connect_error', rej);
  });
}

const TEAMS = [{ name: 'A', color: '#f00' }, { name: 'B', color: '#0f0' }];

function ask<T>(s: Socket, ev: string, payload: unknown): Promise<{ ok: boolean; data?: T; error?: string }> {
  return new Promise((r) => s.emit(ev, payload, r));
}

/** Resolve with the next 'party:state' that satisfies pred. */
function nextState(s: Socket, pred: (st: PartyState) => boolean): Promise<PartyState> {
  return new Promise((r) => {
    const h = (st: PartyState) => {
      if (pred(st)) {
        s.off('party:state', h);
        r(st);
      }
    };
    s.on('party:state', h);
  });
}

describe('party', { timeout: 20000 }, () => {
  it('rejects hosts who are not signed in', async () => {
    const anon = await client();
    const res = await ask(anon, 'host:create', { packLabel: 'x', tracks: [track(1)], teams: [{ name: 'A', color: '#f00' }, { name: 'B', color: '#0f0' }] });
    expect(res.ok).toBe(false);
  });

  it('plays a full game', async () => {
    const host = await client(hostCookie);
    const cues: PartyCue[] = [];
    host.on('party:cue', (c: PartyCue) => cues.push(c));

    const created = await ask<PartyState>(host, 'host:create', {
      packLabel: 'Israeli 80s',
      tracks: [track(1), track(2)],
      teams: [{ name: 'Savta', color: '#3fd8ff' }, { name: 'Cousins', color: '#ff3d7f' }],
    });
    expect(created.ok).toBe(true);
    const code = created.data!.code;
    expect(code).toMatch(/^[A-Z]{4}$/);
    expect(created.data!.joinUrl).toBe(`http://192.168.1.20:5173/play/${code}`);
    // the TV's QR link also carries the judge key; phones never get it
    const judgeKey = created.data!.joinQrUrl!.split('#j=')[1];
    expect(judgeKey).toMatch(/^[\w-]{12}$/);

    const p1 = await client();
    const p2 = await client();
    const j1 = await ask<{ playerId: string; state: PartyState }>(p1, 'player:join', { code, name: 'Noa', teamId: 't1' });
    const j2 = await ask<{ playerId: string; state: PartyState }>(p2, 'player:join', { code, name: 'Dana', teamId: 't2' });
    expect(j1.ok && j2.ok).toBe(true);
    expect(j1.data!.state.joinQrUrl).toBeUndefined();
    // the id a phone rejoins with is its own secret: the state everyone sees has other ids
    const shown = j2.data!.state.teams.flatMap((t) => t.members.map((m) => m.id));
    expect(shown).toHaveLength(2);
    expect(shown).not.toContain(j1.data!.playerId);
    expect(shown).not.toContain(j2.data!.playerId);
    // so someone who read those ids can't take Noa's seat with them: they just get a seat of their own
    const thief = await client();
    const stolen = await ask<{ playerId: string; state: PartyState }>(thief, 'player:join', { code, name: 'Thief', teamId: 't2', playerId: shown[0] });
    expect(stolen.data!.state.teams.flatMap((t) => t.members.map((m) => m.name)).sort()).toEqual(['Dana', 'Noa', 'Thief']);
    // one seat per connection: joining again moves that seat instead of adding one
    const moved = await ask<{ playerId: string; state: PartyState }>(thief, 'player:join', { code, name: 'Thief2', teamId: 't1' });
    expect(moved.data!.playerId).toBe(stolen.data!.playerId);
    expect(moved.data!.state.teams.flatMap((t) => t.members).length).toBe(3);
    thief.disconnect();
    expect((await ask(p2, 'player:join', { code: 'ZZZZ', name: 'X', teamId: 't1' })).ok).toBe(false);

    // start: phones see the round but not the song; host gets the song and a clip cue
    const phoneRound = nextState(p1, (s) => s.phase === 'round');
    const hostRound = nextState(host, (s) => s.phase === 'round');
    host.emit('host:action', { code, action: { type: 'start' } });
    expect((await phoneRound).song).toBeNull();
    const hr = await hostRound;
    expect(hr.song?.title).toBe('Song 1');
    expect(hr.getReady).toBe(true);
    expect(cues.at(-1)).toEqual({ kind: 'load', uri: 'spotify:track:t1' }); // TV loads silently first
    p1.emit('player:buzz'); // too early: ignored during "Get ready"
    const live = await nextState(host, (s) => s.phase === 'round' && !s.getReady);
    expect(live.buzz).toBeNull();
    expect(cues.at(-1)).toEqual({ kind: 'clip', uri: 'spotify:track:t1', ms: 500 });

    // longer clip
    host.emit('host:action', { code, action: { type: 'longer' } });
    await nextState(host, (s) => s.stage === 1);
    expect(cues.at(-1)).toMatchObject({ kind: 'clip', ms: 1000 });

    // Cousins buzz first, Savta's later buzz is ignored
    const buzzed = nextState(host, (s) => s.phase === 'buzzed');
    p2.emit('player:buzz');
    p1.emit('player:buzz');
    const b = await buzzed;
    expect(b.buzz).toMatchObject({ teamId: 't2', playerName: 'Dana' });
    expect(cues.at(-1)).toEqual({ kind: 'stop' });

    // wrong: Cousins lose a point but stay in; Savta buzzes next and gets stage-1 points (4)
    host.emit('host:action', { code, action: { type: 'judge', verdict: 'wrong' } });
    const back = await nextState(host, (s) => s.phase === 'round');
    expect(back.teams.find((t) => t.id === 't2')!.score).toBe(-1);
    p1.emit('player:buzz');
    await nextState(host, (s) => s.phase === 'buzzed' && s.buzz?.teamId === 't1');
    const phoneReveal = nextState(p1, (s) => s.phase === 'reveal');
    host.emit('host:action', { code, action: { type: 'judge', verdict: 'song' } });
    const rev = await phoneReveal;
    expect(rev.song?.title).toBe('Song 1'); // revealed to phones now
    expect(rev.teams.find((t) => t.id === 't1')!.score).toBe(4);
    expect(rev.last).toEqual({ teamId: 't1', points: 4, artistOnly: false });
    expect(cues.at(-1)).toEqual({ kind: 'reveal', uri: 'spotify:track:t1', ms: 200000 });

    // next song, nobody knows, skip → final
    host.emit('host:action', { code, action: { type: 'next' } });
    await nextState(host, (s) => s.phase === 'round' && s.songIndex === 1 && !s.getReady);
    // the penalised team can still buzz on the next song
    const again2 = nextState(host, (s) => s.phase === 'buzzed' && s.buzz?.teamId === 't2');
    p2.emit('player:buzz');
    await again2;
    host.emit('host:action', { code, action: { type: 'judge', verdict: 'wrong' } });
    expect((await nextState(host, (s) => s.phase === 'round')).teams.find((t) => t.id === 't2')!.score).toBe(-2);
    host.emit('host:action', { code, action: { type: 'skip' } });
    await nextState(host, (s) => s.phase === 'reveal' && s.songIndex === 1);
    host.emit('host:action', { code, action: { type: 'next' } });
    const fin = await nextState(host, (s) => s.phase === 'final');
    expect(fin.fastestBuzz?.playerName).toBe('Dana');

    // a reconnecting phone keeps its player id
    const p1b = await client();
    const again = await ask<{ playerId: string }>(p1b, 'player:join', { code, name: 'Noa', teamId: 't1', playerId: j1.data!.playerId });
    expect(again.data!.playerId).toBe(j1.data!.playerId);

    // the host's phone remote finds the party, sees the answer, and can run it
    const remote = await client(hostCookie);
    const cur = await ask<PartyState>(remote, 'host:current', {});
    expect(cur.data?.code).toBe(code);
    const remoteRound = nextState(remote, (s) => s.phase === 'round' && !s.getReady);
    remote.emit('host:action', { code, action: { type: 'rematch' } });
    expect((await remoteRound).song?.title).toBeTruthy(); // remotes get the answer, phones don't
    expect(cues.at(-1)).toMatchObject({ kind: 'clip', ms: 500 }); // audio still goes to the TV only

    // a guest joins by QR as the judge: one seat, sees the answer, runs the game
    const judge = await client();
    // ...which takes the key from the TV's QR: a room code alone isn't enough to see the answers
    expect(await ask(judge, 'player:join', { code, name: 'Abba', teamId: '', role: 'judge' })).toMatchObject({ ok: false, error: 'Scan the QR code on the TV to be the judge.' });
    expect((await ask(judge, 'player:join', { code, name: 'Abba', teamId: '', role: 'judge', judgeKey: 'x'.repeat(12) })).ok).toBe(false);
    const j = await ask<{ playerId: string; state: PartyState }>(judge, 'player:join', { code, name: 'Abba', teamId: '', role: 'judge', judgeKey });
    expect(j.ok).toBe(true);
    expect(j.data!.state.song?.title).toBeTruthy();
    const rival = await client();
    const taken = await ask(rival, 'player:join', { code, name: 'Kid', teamId: '', role: 'judge', judgeKey });
    expect(taken).toMatchObject({ ok: false, error: 'Abba is already the judge.' });
    if (j.data!.state.getReady) await nextState(judge, (s) => !s.getReady);
    const judgeSees = nextState(judge, (s) => s.phase === 'reveal');
    judge.emit('judge:action', { type: 'skip' });
    expect((await judgeSees).judge).toEqual({ name: 'Abba', connected: true });
    judge.emit('judge:action', { type: 'end' }); // judges can't end the party
    judge.emit('judge:action', { type: 'judge', verdict: 'whatever' }); // junk is ignored
    judge.emit('judge:action', 'next');
    const removed = new Promise((r) => judge.once('party:judgeRemoved', r));
    host.emit('host:action', { code, action: { type: 'removeJudge' } });
    await removed;
    // the removed judge doesn't get the seat back, and the key changes: the one still in that phone's address bar
    // is no use after a reload (a fresh connection). The TV's QR carries the new one.
    expect(await ask(judge, 'player:join', { code, name: 'Abba', teamId: '', role: 'judge', judgeKey })).toMatchObject({ ok: false, error: 'The host removed you as judge. Join a team instead.' });
    expect((await ask(judge, 'player:join', { code, name: 'Abba', teamId: 't1' })).ok).toBe(true);
    const newKey = (await ask<PartyState>(host, 'host:resume', { code })).data!.joinQrUrl!.split('#j=')[1];
    expect(newKey).not.toBe(judgeKey);
    const reloaded = await client();
    expect(await ask(reloaded, 'player:join', { code, name: 'Abba', teamId: '', role: 'judge', judgeKey })).toMatchObject({ ok: false, error: 'Scan the QR code on the TV to be the judge.' });
    expect((await ask(rival, 'player:join', { code, name: 'Kid', teamId: '', role: 'judge', judgeKey: newKey })).ok).toBe(true);

    // the same phone in a second tab takes the seat over; the first tab is told its buzzer is dead
    const replaced = new Promise((r) => p2.once('party:replaced', r));
    const tab2 = await client();
    expect((await ask(tab2, 'player:join', { code, name: 'Dana', teamId: 't2', playerId: j2.data!.playerId })).ok).toBe(true);
    await replaced;
    expect((await ask<{ playerId: string }>(p2, 'player:join', { code, name: 'Dana', teamId: 't2', playerId: j2.data!.playerId })).data!.playerId).toBe(j2.data!.playerId);

    // end
    const ended = new Promise((r) => p2.once('party:ended', r));
    host.emit('host:action', { code, action: { type: 'end' } });
    await ended;
    expect((await ask(p2, 'party:peek', { code })).ok).toBe(false);
  });

  it('survives junk, missing acks and floods', async () => {
    const anon = await client();
    // no callback, no payload, wrong types: each of these used to be able to take the server down
    anon.emit('party:peek');
    anon.emit('party:peek', null);
    anon.emit('party:peek', { code: 'ABCD' });
    anon.emit('host:create');
    anon.emit('host:resume', 'x');
    anon.emit('host:current');
    anon.emit('host:action', { code: 5, action: 'end' });
    anon.emit('player:join', 'x');
    anon.emit('player:join', { code: {}, name: [], teamId: 7 }, 'not a function');
    anon.emit('judge:action');
    anon.emit('player:buzz', 1, 2, 3);
    expect(await ask(anon, 'party:peek', { code: 'QQQQ' })).toMatchObject({ ok: false });
    // a flood is answered with "slow down" (or dropped), and the connection works again a moment later
    const answers = await Promise.all(Array.from({ length: 200 }, () => ask(anon, 'host:current', {})));
    expect(answers.some((a) => a.error === 'Too many requests. Slow down.')).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    expect(await ask(anon, 'host:current', {})).toMatchObject({ ok: false, error: 'Sign in first.' });
  });

  it('only lets this site open the socket', async () => {
    await expect(client(hostCookie, 'https://needledrop.omersher.com')).rejects.toThrow();
    await expect(client(hostCookie, 'null')).rejects.toThrow();
    const same = await client(hostCookie, url); // the page's own origin (local dev, LAN)
    const joinBase = await client(undefined, 'http://192.168.1.20:5173'); // the configured public address
    expect(same.connected && joinBase.connected).toBe(true);
  });

  it('caps the seats in a party and reuses the ones phones left', async () => {
    const host = await client(hostCookie);
    const created = await ask<PartyState>(host, 'host:create', { packLabel: 'x', tracks: [track(1), { uri: 'javascript:alert(1)', title: 'bad' }, null], teams: TEAMS });
    expect(created.data!.songCount).toBe(1); // malformed tracks are dropped
    const code = created.data!.code;
    const phones: Socket[] = [];
    for (let i = 0; i < 60; i++) phones.push(await client());
    const joins = await Promise.all(phones.map((s, i) => ask(s, 'player:join', { code, name: `P${i}`, teamId: 't1' })));
    expect(joins.every((j) => j.ok)).toBe(true);
    const extra = await client();
    expect(await ask(extra, 'player:join', { code, name: 'Late', teamId: 't2' })).toMatchObject({ ok: false, error: 'This party is full.' });
    const gone = nextState(host, (s) => s.teams[0].members.some((m) => !m.connected));
    phones[0].disconnect();
    await gone;
    const late = await ask<{ state: PartyState }>(extra, 'player:join', { code, name: 'Late', teamId: 't2' });
    expect(late.ok).toBe(true); // took the seat of the phone that left
    expect(late.data!.state.teams.flatMap((t) => t.members).length).toBe(60);
    [...phones, extra, host].forEach((s) => s.disconnect());
  });

  it('lets an outside address in up to its cap, counting only connected phones', async () => {
    const host = await client(hostCookie);
    const code = (await ask<PartyState>(host, 'host:create', { packLabel: 'x', tracks: [track(1)], teams: TEAMS })).data!.code;
    const out = '203.0.113.9';
    const phones: Socket[] = [];
    for (let i = 0; i < 40; i++) phones.push(await client(undefined, undefined, out));
    expect((await Promise.all(phones.map((s, i) => ask(s, 'player:join', { code, name: `O${i}`, teamId: 't1' })))).every((j) => j.ok)).toBe(true);
    const one = await client(undefined, undefined, out);
    expect(await ask(one, 'player:join', { code, name: 'Extra', teamId: 't2' })).toMatchObject({ ok: false, error: 'Too many phones have joined from your network.' });
    // a phone that dropped off doesn't count, and its seat is the one that makes way
    const off = nextState(host, (s) => s.teams[0].members.some((m) => !m.connected));
    phones[0].disconnect();
    await off;
    const inNow = await ask<{ state: PartyState }>(one, 'player:join', { code, name: 'Extra', teamId: 't2' });
    expect(inNow.ok).toBe(true);
    const names = inNow.data!.state.teams.flatMap((t) => t.members.map((m) => m.name));
    expect(names).toHaveLength(40);
    expect(names).not.toContain('O0');
    [...phones, one].forEach((s) => s.disconnect());
  });

  it('tells the old party it ended when the host opens a new one', async () => {
    const host = await client(hostCookie);
    const first = (await ask<PartyState>(host, 'host:create', { packLabel: 'x', tracks: [track(1)], teams: TEAMS })).data!.code;
    const phone = await client();
    await ask(phone, 'player:join', { code: first, name: 'Stay', teamId: 't1' });
    const ended = new Promise((r) => phone.once('party:ended', r));
    const second = (await ask<PartyState>(host, 'host:create', { packLabel: 'y', tracks: [track(2)], teams: TEAMS })).data!.code;
    await ended;
    expect(second).not.toBe(first);
    expect((await ask(phone, 'party:peek', { code: first })).ok).toBe(false);
  });

  it('stops answering an address that keeps guessing codes, but not phones repeating one old code', async () => {
    const host = await client(hostCookie);
    const code = (await ask<PartyState>(host, 'host:create', { packLabel: 'x', tracks: [track(1)], teams: TEAMS })).data!.code;
    // a house full of phones still asking for last night's party: the same wrong code, over and over
    const house = '203.0.113.20';
    const stale = await Promise.all(Array.from({ length: 5 }, () => client(undefined, undefined, house)));
    for (const s of stale) for (let i = 0; i < 40; i++) await ask(s, 'player:join', { code: 'OLDD', name: 'N', teamId: 't1' });
    const fresh = await client(undefined, undefined, house);
    expect((await ask(fresh, 'player:join', { code, name: 'New', teamId: 't1' })).ok).toBe(true);
    // someone trying code after code from one address
    const guess = '203.0.113.21';
    const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const guessers = await Promise.all(Array.from({ length: 4 }, () => client(undefined, undefined, guess)));
    for (const [g, s] of guessers.entries()) {
      for (let i = 0; i < 40; i++) expect(await ask(s, 'party:peek', { code: `Z${letters[g]}${letters[i % 24]}${letters[Math.floor(i / 24)]}` })).toMatchObject({ ok: false });
    }
    expect(await ask(guessers[0], 'party:peek', { code })).toMatchObject({ ok: false, error: 'Too many wrong codes. Wait a minute and try again.' });
    expect(await ask(guessers[1], 'player:join', { code, name: 'G', teamId: 't1' })).toMatchObject({ ok: false });
  });
});
