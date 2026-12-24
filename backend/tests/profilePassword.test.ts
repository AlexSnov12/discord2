import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { DB } from '../src/db.js';
import { buildApp } from '../src/index.js';
import { removeLivekitParticipant, renameLivekitParticipant } from '../src/livekitNames.js';
import { buildAuthOnlyApp, register, sessionCookie, testConfig } from './helpers.js';

const PASSWORD = 'contraseña-larga';

describe('POST /api/auth/password', () => {
  let app: FastifyInstance;
  let db: DB;

  afterEach(async () => {
    await app.close();
  });

  const me = (cookie: string) => app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
  const login = (username: string, password: string, ip = '10.0.0.1') =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: ip });
  const change = (cookie: string | null, currentPassword: string, newPassword: string, ip = '10.0.0.1') =>
    app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: cookie ? { cookie } : {},
      payload: { currentPassword, newPassword },
      remoteAddress: ip,
    });

  it('needs a session', async () => {
    ({ app, db } = await buildAuthOnlyApp());
    expect((await change(null, PASSWORD, 'otra-contraseña')).statusCode).toBe(401);
  });

  it('verifies the current password and validates the new one like the sign-up', async () => {
    ({ app, db } = await buildAuthOnlyApp());
    const cookie = sessionCookie(await register(app, 'ana'));
    const before = (db.prepare('SELECT password_hash AS h FROM users').get() as { h: string }).h;

    const wrong = await change(cookie, 'no-es-esta', 'otra-contraseña');
    expect(wrong.statusCode).toBe(403); // not 401: the session stays valid
    expect((await me(cookie)).statusCode).toBe(200);
    expect((await change(cookie, PASSWORD, 'corta')).statusCode).toBe(400);
    expect((await change(cookie, PASSWORD, 'x'.repeat(129))).statusCode).toBe(400);
    expect((await change(cookie, PASSWORD, PASSWORD)).statusCode).toBe(400);
    expect((db.prepare('SELECT password_hash AS h FROM users').get() as { h: string }).h).toBe(before);
  });

  it('changes the password with the same scrypt hash, keeps this session and closes the others', async () => {
    ({ app, db } = await buildAuthOnlyApp());
    const cookie = sessionCookie(await register(app, 'ana'));
    const other = sessionCookie(await login('ana', PASSWORD));
    const third = sessionCookie(await login('ana', PASSWORD));
    await register(app, 'beto');
    const betoOther = sessionCookie(await login('beto', PASSWORD));

    const res = await change(cookie, PASSWORD, 'nueva-contraseña');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, revokedSessions: 2 });
    const renewed = sessionCookie(res);

    expect((await me(cookie)).statusCode).toBe(200);
    expect((await me(renewed)).statusCode).toBe(200);
    expect((await me(other)).statusCode).toBe(401);
    expect((await me(third)).statusCode).toBe(401);
    expect((await me(betoOther)).statusCode).toBe(200); // other accounts untouched

    const hash = (db.prepare("SELECT password_hash AS h FROM users WHERE username = 'ana'").get() as { h: string }).h;
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect((await login('ana', PASSWORD)).statusCode).toBe(401);
    expect((await login('ana', 'nueva-contraseña')).statusCode).toBe(200);
  });

  it('rate limits wrong current passwords per account, even with a correct one afterwards', async () => {
    ({ app, db } = await buildAuthOnlyApp(testConfig({ loginMaxFailuresPerUser: 2, loginMaxFailuresPerIp: 100 })));
    const cookie = sessionCookie(await register(app, 'ana'));
    expect((await change(cookie, 'mala-1', 'nueva-contraseña', '10.0.0.2')).statusCode).toBe(403);
    expect((await change(cookie, 'mala-2', 'nueva-contraseña', '10.0.0.3')).statusCode).toBe(403);
    const blocked = await change(cookie, PASSWORD, 'nueva-contraseña', '10.0.0.4');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login('ana', PASSWORD)).statusCode).toBe(200); // password unchanged
  });
});

type Msg = { type: string; [k: string]: unknown };

/** Minimal buffered WebSocket client. */
function openClient(url: string, cookie: string) {
  const ws = new WebSocket(url, { headers: { cookie } });
  const messages: Msg[] = [];
  const waiters: Array<{ pred: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as Msg;
    messages.push(msg);
    for (const w of waiters.splice(0)) {
      if (w.pred(msg)) w.resolve(msg);
      else waiters.push(w);
    }
  });
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  const next = (pred: (m: Msg) => boolean, from = 0) =>
    new Promise<Msg>((resolve, reject) => {
      const found = messages.slice(from).find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), 3000);
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  return { ws, messages, closed, next, send: (p: unknown) => ws.send(JSON.stringify(p)) };
}

describe('display name and password change reach the live hub', () => {
  let app: FastifyInstance;
  let db: DB;
  let url: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    // An unreachable LiveKit: renaming the participant is best effort and must not break anything.
    app = buildApp(testConfig({ livekitInternalUrl: 'http://127.0.0.1:9' }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `ws://127.0.0.1:${(app.server.address() as { port: number }).port}/ws`;
    db = (app as unknown as { db: DB }).db;
  });
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    await app.close();
  });

  const connect = async (cookie: string) => {
    const c = openClient(url, cookie);
    sockets.push(c.ws);
    await c.next((m) => m.type === 'playlist:state');
    return c;
  };
  const textChannel = () => (db.prepare("SELECT id FROM channels WHERE type='text' LIMIT 1").get() as { id: number }).id;
  const voiceChannel = () => (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;

  it('a new display name shows in history, presence, new messages and LiveKit tokens', async () => {
    const anaCookie = sessionCookie(await register(app, 'ana'));
    const betoCookie = sessionCookie(await register(app, 'beto'));
    const ana = await connect(anaCookie);
    const beto = await connect(betoCookie);
    const channelId = textChannel();

    ana.send({ type: 'chat:send', channelId, content: 'antes' });
    await beto.next((m) => m.type === 'chat:message');

    const mark = beto.messages.length;
    const upd = await app.inject({
      method: 'PATCH',
      url: '/api/auth/profile',
      headers: { cookie: anaCookie },
      payload: { displayName: '  Ana López ' },
    });
    expect(upd.statusCode).toBe(200);
    const renewed = sessionCookie(upd);

    // Everyone hears about it at once: rename event + fresh presence.
    const event = await beto.next((m) => m.type === 'user:updated', mark);
    expect(event.user).toMatchObject({ username: 'Ana López' });
    const presence = await beto.next(
      (m) => m.type === 'presence:state' && (m.users as Array<{ username: string }>).some((u) => u.username === 'Ana López'),
      mark,
    );
    expect((presence.users as Array<{ username: string }>).map((u) => u.username).sort()).toEqual(['Ana López', 'beto']);

    // The already open socket uses the new name for new messages (no reconnect needed).
    const after = beto.messages.length;
    ana.send({ type: 'chat:send', channelId, content: 'después' });
    const fresh = await beto.next((m) => m.type === 'chat:message', after);
    expect(fresh.message).toMatchObject({ content: 'después', username: 'Ana López' });

    // Old messages are resolved by user id, so the history shows the new name too.
    const history = await app.inject({ method: 'GET', url: `/api/channels/${channelId}/messages`, headers: { cookie: betoCookie } });
    expect((history.json() as { messages: Array<{ content: string; username: string }> }).messages.map((m) => [m.content, m.username])).toEqual([
      ['antes', 'Ana López'],
      ['después', 'Ana López'],
    ]);

    // Joining (or reconnecting to) a call carries the display name as the LiveKit participant name.
    const lk = await app.inject({
      method: 'POST',
      url: '/api/media/livekit-token',
      headers: { cookie: renewed },
      payload: { channelId: voiceChannel() },
    });
    expect(lk.statusCode).toBe(200);
    const claims = JSON.parse(Buffer.from((lk.json() as { token: string }).token.split('.')[1]!, 'base64url').toString()) as {
      name: string;
      sub: string;
    };
    expect(claims).toMatchObject({ name: 'Ana López', sub: expect.stringMatching(/^user-\d+$/) });

    // Clearing it falls back to the username everywhere.
    const cleared = await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie: renewed }, payload: { displayName: '' } });
    expect(cleared.statusCode).toBe(200);
    const back = await beto.next((m) => m.type === 'user:updated' && (m.user as { username: string }).username === 'ana', after);
    expect(back.user).toMatchObject({ username: 'ana' });
  });

  it('a password change closes the WebSockets of the other sessions only', async () => {
    const reg = await register(app, 'ana');
    const mine = sessionCookie(reg);
    const otherLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ana', password: PASSWORD } });
    const other = sessionCookie(otherLogin);
    const keep = await connect(mine);
    const lose = await connect(other);

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie: mine },
      payload: { currentPassword: PASSWORD, newPassword: 'nueva-contraseña' },
    });
    expect(res.statusCode).toBe(200);
    expect(await lose.closed).toBe(4002);
    expect(keep.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe('renameLivekitParticipant', () => {
  it('renames the user (and the viewer twin) only in voice rooms that exist, skipping misses', async () => {
    const { app, db } = await buildAuthOnlyApp();
    try {
      const voiceId = (db.prepare("SELECT id FROM channels WHERE type='voice' LIMIT 1").get() as { id: number }).id;
      const calls: Array<[string, string, string | undefined]> = [];
      const fake = {
        listRooms: async () => [{ name: `voice-${voiceId}` }, { name: 'otra-sala' }] as never,
        updateParticipant: (async (room: string, identity: string, opts: { name?: string }) => {
          calls.push([room, identity, opts.name]);
          if (identity.endsWith('-viewer')) throw new Error('participant not found');
          return {} as never;
        }) as never,
      };
      const n = await renameLivekitParticipant(testConfig(), db, 7, 'Ana López', fake);
      expect(n).toBe(1);
      expect(calls).toEqual([
        [`voice-${voiceId}`, 'user-7', 'Ana López'],
        [`voice-${voiceId}`, 'user-7-viewer', 'Ana López'],
      ]);
    } finally {
      await app.close();
    }
  });
});

describe('removeLivekitParticipant', () => {
  it('saca al usuario (y su gemelo viewer) de las salas de voz, salvo las que se conservan', async () => {
    const { app, db } = await buildAuthOnlyApp();
    try {
      const ids = (db.prepare("SELECT id FROM channels WHERE type='voice'").all() as Array<{ id: number }>).map((c) => c.id);
      const voiceId = ids[0];
      const calls: Array<[string, string]> = [];
      const fake = {
        listRooms: async () => [{ name: `voice-${voiceId}` }, { name: 'otra-sala' }] as never,
        removeParticipant: (async (room: string, identity: string) => {
          calls.push([room, identity]);
          if (identity.endsWith('-viewer')) throw new Error('participant not found');
        }) as never,
      };
      const removed = await removeLivekitParticipant(testConfig(), db, 7, new Set(), fake);
      expect(removed).toBe(1);
      expect(calls).toEqual([
        [`voice-${voiceId}`, 'user-7'],
        [`voice-${voiceId}`, 'user-7-viewer'],
      ]);
      calls.length = 0;
      expect(await removeLivekitParticipant(testConfig(), db, 7, new Set([`voice-${voiceId}`]), fake)).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
