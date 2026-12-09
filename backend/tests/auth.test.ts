import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../src/db.js';
import { hashPassword, verifyPassword, signToken, verifyToken } from '../src/auth.js';
import { buildAuthOnlyApp, register, sessionCookie, testConfig } from './helpers.js';

const userCount = (db: DB) => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

describe('password hashing & tokens', () => {
  it('hashes with scrypt and verifies correctly', () => {
    const hash = hashPassword('s3cret-pass');
    expect(hash).toMatch(/^scrypt\$/);
    expect(hash).not.toContain('s3cret-pass');
    expect(verifyPassword('s3cret-pass', hash)).toBe(true);
    expect(verifyPassword('wrong-pass', hash)).toBe(false);
    expect(verifyPassword('s3cret-pass', 'garbage')).toBe(false);
    expect(hashPassword('same')).not.toBe(hashPassword('same'));
  });

  it('signs and verifies JWTs, rejecting tampering, wrong secret and expiry', () => {
    const secret = 'x'.repeat(32);
    const user = { id: 7, username: 'ana', role: 'admin' as const };
    const token = signToken(user, secret);
    expect(token.split('.')).toHaveLength(3);
    expect(verifyToken(token, secret)).toEqual(user);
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
    expect(ok.json()).toEqual({ inviteCode: 'codigo-secreto' });
  });
});
