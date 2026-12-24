import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../src/db.js';
import { hashPassword, verifyPassword, signToken, verifyToken } from '../src/auth.js';
import { INVITE, buildAuthOnlyApp, register, sessionCookie, testConfig } from './helpers.js';
import { buildApp } from '../src/index.js';
import WebSocket from 'ws';

const userCount = (db: DB) => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

describe('password hashing & tokens', () => {
  it('hashes with scrypt and verifies correctly', async () => {
    const hash = await hashPassword('s3cret-pass');
    expect(hash).toMatch(/^scrypt\$/);
    expect(hash).not.toContain('s3cret-pass');
    expect(await verifyPassword('s3cret-pass', hash)).toBe(true);
    expect(await verifyPassword('wrong-pass', hash)).toBe(false);
    expect(await verifyPassword('s3cret-pass', 'garbage')).toBe(false);
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('hashes asynchronously: the event loop keeps running during scrypt', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await Promise.all([hashPassword('a-password'), hashPassword('b-password'), hashPassword('c-password')]);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });

  it('signs and verifies JWTs, rejecting tampering, wrong secret and expiry', () => {
    const secret = 'x'.repeat(32);
    const user = { id: 7, username: 'ana', role: 'admin' as const };
    const token = signToken(user, secret);
    expect(token.split('.')).toHaveLength(3);
    expect(verifyToken(token, secret)).toEqual({ ...user, sessionId: null, expiresAt: expect.any(Number) });
    expect(verifyToken(signToken(user, secret, 60, 'sesion-1'), secret)).toEqual({ ...user, sessionId: 'sesion-1', expiresAt: expect.any(Number) });
    expect(verifyToken(token, 'y'.repeat(32))).toBeNull();

    const [h, p, s] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), role: 'admin', id: 1 })).toString('base64url');
    expect(verifyToken(`${h}.${forged}.${s}`, secret)).toBeNull();

    const expired = signToken(user, secret, -10);
    expect(verifyToken(expired, secret)).toBeNull();
    expect(verifyToken('not-a-jwt', secret)).toBeNull();
  });
});

describe('auth routes', () => {
  let app: FastifyInstance;
  let db: DB;

  beforeEach(async () => {
    ({ app, db } = await buildAuthOnlyApp());
  });
  afterEach(async () => {
    await app.close();
  });

  it('rejects registration with a wrong invite code (403) and inserts no user', async () => {
    const res = await register(app, 'ana', 'contraseña-larga', 'incorrecto');
    expect(res.statusCode).toBe(403);
    expect(userCount(db)).toBe(0);
    expect(res.cookies.find((c) => c.name === 'd2_session')).toBeUndefined();
  });

  it('rejects registration with a missing invite code (403) and inserts no user', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'ana', password: 'contraseña-larga' },
    });
    expect([400, 403]).toContain(res.statusCode);
    expect(userCount(db)).toBe(0);
  });

  it('registers first user as admin and next as member, with an HTTP-only session cookie', async () => {
    const first = await register(app, 'ana');
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ user: { username: 'ana', role: 'admin' } });
    const cookie = first.cookies.find((c) => c.name === 'd2_session');
    expect(cookie).toBeDefined();
    expect(cookie!.httpOnly).toBe(true);
    expect(cookie!.sameSite).toBe('Lax');
    expect(cookie!.path).toBe('/');

    const second = await register(app, 'beto');
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({ user: { username: 'beto', role: 'member' } });

    const row = db.prepare("SELECT password_hash FROM users WHERE username = 'ana'").get() as { password_hash: string };
    expect(row.password_hash).not.toContain('contraseña-larga');
  });

  it('registers ADMIN_USERNAME as a member once an admin exists', async () => {
    await app.close();
    ({ app, db } = await buildAuthOnlyApp(testConfig({ adminUsername: 'Jefe' })));
    expect((await register(app, 'ana')).json()).toMatchObject({ user: { role: 'admin' } });
    const res = await register(app, 'jefe');
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ user: { username: 'jefe', role: 'member' } });
  });

  it('grants admin to ADMIN_USERNAME during the initial setup (no admin yet)', async () => {
    await app.close();
    ({ app, db } = await buildAuthOnlyApp(testConfig({ adminUsername: 'Jefe' })));
    await register(app, 'ana');
    // e.g. an old database whose only admin was demoted or deleted
    db.prepare("UPDATE users SET role = 'member'").run();
    const res = await register(app, 'jefe');
    expect(res.json()).toMatchObject({ user: { role: 'admin' } });
    expect((await register(app, 'otro')).json()).toMatchObject({ user: { role: 'member' } });
  });

  it('rejects duplicate usernames (case-insensitive) with 409', async () => {
    expect((await register(app, 'ana')).statusCode).toBe(201);
    expect((await register(app, 'ana')).statusCode).toBe(409);
    expect((await register(app, 'ANA')).statusCode).toBe(409);
    expect(userCount(db)).toBe(1);
  });

  it('validates username and password shape with 400', async () => {
    expect((await register(app, 'a')).statusCode).toBe(400);
    expect((await register(app, 'con espacios')).statusCode).toBe(400);
    expect((await register(app, 'valido', 'corta')).statusCode).toBe(400);
    expect(userCount(db)).toBe(0);
  });

  it('returns identical 401 for wrong password and unknown user', async () => {
    await register(app, 'ana');
    const wrongPass = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'ana', password: 'otra-contraseña' },
    });
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'nadie', password: 'otra-contraseña' },
    });
    expect(wrongPass.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrongPass.json()).toEqual({ error: 'Invalid credentials' });
    expect(unknown.json()).toEqual({ error: 'Invalid credentials' });
    expect(wrongPass.cookies.find((c) => c.name === 'd2_session')).toBeUndefined();
  });

  it('logs in with correct credentials and sets a session cookie', async () => {
    await register(app, 'ana');
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'ANA', password: 'contraseña-larga' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ user: { username: 'ana', role: 'admin' } });
    expect(sessionCookie(res)).toMatch(/^d2_session=/);
  });

  it('GET /api/auth/me returns the user with a valid cookie and 401 otherwise', async () => {
    const reg = await register(app, 'ana');
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: sessionCookie(reg) } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: expect.any(Number), username: 'ana', role: 'admin' });

    expect((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: 'd2_session=bogus' } })).statusCode,
    ).toBe(401);
  });

  it('accepts a Bearer token as an alternative to the cookie', async () => {
    const reg = await register(app, 'ana');
    const token = reg.json().token as string;
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a valid token whose user no longer exists', async () => {
    const reg = await register(app, 'ana');
    db.prepare('DELETE FROM users').run();
    const res = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: sessionCookie(reg) } });
    expect(res.statusCode).toBe(401);
  });

  it('logout clears the session cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(res.statusCode).toBe(200);
    const cleared = res.cookies.find((c) => c.name === 'd2_session');
    expect(cleared?.value).toBe('');
  });

  it('updates displayName, username, and avatarUrl via PATCH /api/auth/profile', async () => {
    const reg1 = await register(app, 'ana');
    await register(app, 'luis');
    const cookie = sessionCookie(reg1);

    const dup = await app.inject({
      method: 'PATCH',
      url: '/api/auth/profile',
      headers: { cookie },
      payload: { username: 'luis' },
    });
    expect(dup.statusCode).toBe(409);

    const badImg = await app.inject({
      method: 'PATCH',
      url: '/api/auth/profile',
      headers: { cookie },
      payload: { avatarUrl: 'https://evil.com/x.png' },
    });
    expect(badImg.statusCode).toBe(400);

    const ok = await app.inject({
      method: 'PATCH',
      url: '/api/auth/profile',
      headers: { cookie },
      payload: {
        username: 'ana_pro',
        displayName: 'Ana G.',
        avatarUrl: 'data:image/png;base64,iVBORw0KGgo=',
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user).toMatchObject({
      username: 'ana_pro',
      displayName: 'Ana G.',
      avatarUrl: 'data:image/png;base64,iVBORw0KGgo=',
    });
  });

  it('serves the stored avatar at /api/users/:id/avatar', async () => {
    const reg = await register(app, 'ana');
    const cookie = sessionCookie(reg);
    const id = reg.json().user.id as number;
    const png = 'data:image/png;base64,iVBORw0KGgo=';

    const none = await app.inject({ method: 'GET', url: `/api/users/${id}/avatar`, headers: { cookie } });
    expect(none.statusCode).toBe(404);

    await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { avatarUrl: png } });

    const anon = await app.inject({ method: 'GET', url: `/api/users/${id}/avatar` });
    expect(anon.statusCode).toBe(401);

    const res = await app.inject({ method: 'GET', url: `/api/users/${id}/avatar`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload.equals(Buffer.from('iVBORw0KGgo=', 'base64'))).toBe(true);

  });

  it('lists every registered user with public fields only at GET /api/users', async () => {
    const anaReg = await register(app, 'ana');
    const cookie = sessionCookie(anaReg);
    const anaId = anaReg.json().user.id as number;
    await register(app, 'zoe');
    const luisId = (await register(app, 'luis')).json().user.id as number;
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { displayName: 'Ana G.', avatarUrl: png } });

    expect((await app.inject({ method: 'GET', url: '/api/users' })).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const users = res.json().users as Array<Record<string, unknown>>;
    expect(users.map((u) => u.username)).toEqual(['Ana G.', 'luis', 'zoe']); // visible name, sorted
    expect(users[0]).toEqual({ id: anaId, username: 'Ana G.', avatarUrl: expect.stringMatching(new RegExp(`^/api/users/${anaId}/avatar\\?v=`)), role: 'admin' });
    expect(users[1]).toEqual({ id: luisId, username: 'luis', avatarUrl: null, role: 'member' });
    expect(res.body).not.toContain('password');
    expect(res.body).not.toContain('base64');
  });

  it('exposes GET /api/auth/invite-info only to admin', async () => {
    const adminReg = await register(app, 'ana');
    const memberReg = await register(app, 'luis');

    expect((await app.inject({ method: 'GET', url: '/api/auth/invite-info' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/auth/invite-info',
          headers: { cookie: sessionCookie(memberReg) },
        })
      ).statusCode,
    ).toBe(403);

    const ok = await app.inject({
      method: 'GET',
      url: '/api/auth/invite-info',
      headers: { cookie: sessionCookie(adminReg) },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ inviteCode: 'codigo-secreto' });
    expect(ok.json()).toHaveProperty('inviteBaseUrl');
  });
});

describe('login sessions (revocable tokens)', () => {
  let app: FastifyInstance;
  let db: DB;

  beforeEach(async () => {
    ({ app, db } = await buildAuthOnlyApp());
  });
  afterEach(async () => {
    await app.close();
  });

  const me = (headers: Record<string, string>) => app.inject({ method: 'GET', url: '/api/auth/me', headers });
  const login = (username: string, password = 'contraseña-larga', ip = '10.0.0.1') =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: ip });

  it('logout revokes the token: the same cookie and Bearer token stop working', async () => {
    const res = await register(app, 'ana');
    const cookie = sessionCookie(res);
    const token = (res.json() as { token: string }).token;
    expect((await me({ cookie })).statusCode).toBe(200);
    expect((await me({ authorization: `Bearer ${token}` })).statusCode).toBe(200);

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(200);
    expect((await me({ cookie })).statusCode).toBe(401);
    expect((await me({ authorization: `Bearer ${token}` })).statusCode).toBe(401);
    expect((db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as { n: number }).n).toBe(0);
  });

  it('logging out one session leaves the user\'s other sessions open', async () => {
    const first = sessionCookie(await register(app, 'ana'));
    const second = sessionCookie(await login('ana'));
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: first } });
    expect((await me({ cookie: first })).statusCode).toBe(401);
    expect((await me({ cookie: second })).statusCode).toBe(200);
  });

  it('refuses tokens without a session id and tokens whose session expired', async () => {
    const res = await register(app, 'ana');
    const user = (res.json() as { user: { id: number; username: string; role: 'admin' } }).user;
    const legacy = signToken(user, testConfig().jwtSecret, 3600);
    expect((await me({ authorization: `Bearer ${legacy}` })).statusCode).toBe(401);

    db.prepare('UPDATE auth_sessions SET expires_at = ?').run(Date.now() - 1);
    expect((await me({ cookie: sessionCookie(res) })).statusCode).toBe(401);
  });

  it('a profile update keeps the same session (logout still revokes it)', async () => {
    const cookie = sessionCookie(await register(app, 'ana'));
    const upd = await app.inject({ method: 'PATCH', url: '/api/auth/profile', headers: { cookie }, payload: { username: 'ana2' } });
    expect(upd.statusCode).toBe(200);
    const renewed = sessionCookie(upd);
    expect((db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get() as { n: number }).n).toBe(1);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: renewed } });
    expect((await me({ cookie })).statusCode).toBe(401);
    expect((await me({ cookie: renewed })).statusCode).toBe(401);
  });

  it('logout without a valid session still succeeds and clears the cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: 'd2_session=basura' } });
    expect(res.statusCode).toBe(200);
    expect(res.cookies.find((c) => c.name === 'd2_session')?.value).toBe('');
  });
});

describe('login rate limits', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app.close();
  });

  const login = (username: string, password: string, ip: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: ip });

  it('blocks a username after too many failures, from any IP, and a success resets it', async () => {
    ({ app } = await buildAuthOnlyApp(testConfig({ loginMaxFailuresPerUser: 3, loginMaxFailuresPerIp: 100 })));
    await register(app, 'ana');
    expect((await login('ana', 'mala-1', '10.0.0.1')).statusCode).toBe(401);
    expect((await login('ana', 'contraseña-larga', '10.0.0.1')).statusCode).toBe(200); // resets
    for (let i = 0; i < 3; i++) expect((await login('ana', `mala-${i}`, `10.0.0.${i + 2}`)).statusCode).toBe(401);
    const blocked = await login('ANA', 'contraseña-larga', '10.9.9.9');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // other users are not affected
    await register(app, 'beto');
    expect((await login('beto', 'contraseña-larga', '10.9.9.9')).statusCode).toBe(200);
  });

  it('blocks an IP after too many failures (unknown users and wrong invite codes count)', async () => {
    ({ app } = await buildAuthOnlyApp(testConfig({ loginMaxFailuresPerIp: 3, loginMaxFailuresPerUser: 100 })));
    expect((await login('nadie', 'x', '10.0.0.7')).statusCode).toBe(401);
    expect((await login('otro', 'x', '10.0.0.7')).statusCode).toBe(401);
    const badInvite = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'nuevo', password: 'contraseña-larga', inviteCode: 'mal' },
      remoteAddress: '10.0.0.7',
    });
    expect(badInvite.statusCode).toBe(403);
    expect((await login('nadie', 'x', '10.0.0.7')).statusCode).toBe(429);
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'nuevo', password: 'contraseña-larga', inviteCode: INVITE },
      remoteAddress: '10.0.0.7',
    });
    expect(reg.statusCode).toBe(429);
    expect((await login('nadie', 'x', '10.0.0.8')).statusCode).toBe(401);
  });
});

describe('logout closes the session\'s WebSockets', () => {
  it('closes sockets of the revoked session with 4002 and keeps other sessions connected', async () => {
    const app = buildApp(testConfig(), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const open = (cookie: string) =>
      new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
        const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
        ws.once('message', () => resolve({ ws, closed })); // hello
        ws.once('error', reject);
      });
    try {
      const reg = await register(app, 'ana');
      const cookieA = sessionCookie(reg);
      const cookieB = sessionCookie(
        await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ana', password: 'contraseña-larga' } }),
      );
      const a1 = await open(cookieA);
      const a2 = await open(cookieA);
      const b = await open(cookieB);

      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: cookieA } });
      expect(await a1.closed).toBe(4002);
      expect(await a2.closed).toBe(4002);
      expect(b.ws.readyState).toBe(WebSocket.OPEN);

      // The revoked token cannot open a new socket either.
      const again = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: cookieA } });
      expect(await new Promise<number>((r) => again.once('close', (code) => r(code)))).toBe(4001);
      b.ws.terminate();
    } finally {
      await app.close();
    }
  });
});
