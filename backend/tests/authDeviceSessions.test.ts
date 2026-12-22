import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../src/db.js';
import { detectSessionDevice, sessionTtlFor } from '../src/auth.js';
import { buildAuthOnlyApp, register, sessionCookie, testConfig } from './helpers.js';

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36 Discord2Android/2.9.0 (Redmi Note 13; Android 15)';
const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DAY = 24 * 60 * 60;

const cookieMaxAge = (res: { cookies: Array<{ name: string; maxAge?: number }> }) =>
  res.cookies.find((c) => c.name === 'd2_session')?.maxAge;

describe('detectSessionDevice', () => {
  it('recognises the Android shell and labels it with the model it reports', () => {
    expect(detectSessionDevice(ANDROID_UA)).toEqual({ client: 'android', label: 'Redmi Note 13 · Android 15' });
    expect(detectSessionDevice('Mozilla/5.0 Discord2Android/0.1.0')).toEqual({ client: 'android', label: 'Android' });
  });

  it('also accepts the shell header (X-Discord2-Client: android/<version>) without the User-Agent marker', () => {
    expect(detectSessionDevice(DESKTOP_UA, 'android/0.1.0')).toEqual({ client: 'android', label: 'Android' });
    expect(detectSessionDevice(ANDROID_UA, 'android/0.1.0').label).toBe('Redmi Note 13 · Android 15');
    expect(detectSessionDevice(DESKTOP_UA, 'ios/1.0').client).toBe('web');
    expect(detectSessionDevice(DESKTOP_UA, 'android/<script>').client).toBe('web');
  });

  it('treats everything else (browsers, desktop app, no header) as web', () => {
    expect(detectSessionDevice(DESKTOP_UA)).toEqual({ client: 'web', label: null });
    expect(detectSessionDevice('Mozilla/5.0 (Linux; Android 15; Pixel 8) Chrome/131.0 Mobile Safari/537.36').client).toBe('web');
    expect(detectSessionDevice(undefined)).toEqual({ client: 'web', label: null });
  });

  it('gives Android sessions their own lifetime (180 days by default)', () => {
    const config = testConfig();
    expect(config.mobileSessionTtlSec).toBe(180 * DAY);
    expect(sessionTtlFor('android', config)).toBe(180 * DAY);
    expect(sessionTtlFor('web', config)).toBe(config.sessionTtlSec);
  });
});

describe('sessions per device', () => {
  let app: FastifyInstance;
  let db: DB;

  beforeEach(async () => {
    ({ app, db } = await buildAuthOnlyApp());
    await register(app, 'ana');
  });
  afterEach(async () => {
    await app.close();
  });

  const login = (ua: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'user-agent': ua },
      payload: { username: 'ana', password: 'contraseña-larga' },
    });

  const sessionRow = (client: string) =>
    db.prepare('SELECT id, label, expires_at AS expiresAt FROM auth_sessions WHERE client = ?').get(client) as
      | { id: string; label: string | null; expiresAt: number }
      | undefined;

  it('an Android login gets a 180-day session and cookie; a browser login keeps 30 days', async () => {
    const phone = await login(ANDROID_UA);
    expect(phone.statusCode).toBe(200);
    expect(cookieMaxAge(phone)).toBe(180 * DAY);
    const row = sessionRow('android')!;
    expect(row.label).toBe('Redmi Note 13 · Android 15');
    expect(row.expiresAt).toBeGreaterThan(Date.now() + 179 * DAY * 1000);

    const pc = await login(DESKTOP_UA);
    expect(cookieMaxAge(pc)).toBe(30 * DAY);
  });

  it('/api/auth/me slides an Android session forward, but not a browser one', async () => {
    const cookie = sessionCookie(await login(ANDROID_UA));
    const { id } = sessionRow('android')!;
    // Pretend the session was opened 100 days ago.
    db.prepare('UPDATE auth_sessions SET expires_at = ? WHERE id = ?').run(Date.now() + 80 * DAY * 1000, id);

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(cookieMaxAge(me)).toBe(180 * DAY);
    expect(sessionRow('android')!.expiresAt).toBeGreaterThan(Date.now() + 179 * DAY * 1000);

    // Right after a renewal, /me does not rewrite the cookie again.
    const again = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: sessionCookie(me) } });
    expect(again.statusCode).toBe(200);
    expect(cookieMaxAge(again)).toBeUndefined();

    const web = sessionCookie(await login(DESKTOP_UA));
    const webMe = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: web } });
    expect(cookieMaxAge(webMe)).toBeUndefined();
  });

  it('lists the user own sessions and revokes another device', async () => {
    const phone = sessionCookie(await login(ANDROID_UA));
    const pc = sessionCookie(await login(DESKTOP_UA));

    const list = await app.inject({ method: 'GET', url: '/api/auth/sessions', headers: { cookie: pc } });
    expect(list.statusCode).toBe(200);
    const sessions = list.json().sessions as Array<{ id: string; client: string; label: string | null; current: boolean }>;
    const phoneSession = sessions.find((s) => s.client === 'android')!;
    expect(phoneSession).toMatchObject({ label: 'Redmi Note 13 · Android 15', current: false });
    expect(sessions.filter((s) => s.current)).toHaveLength(1);

    const del = await app.inject({ method: 'DELETE', url: `/api/auth/sessions/${phoneSession.id}`, headers: { cookie: pc } });
    expect(del.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: phone } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: pc } })).statusCode).toBe(200);
  });

  it('cannot revoke somebody else session', async () => {
    await login(ANDROID_UA);
    const { id } = sessionRow('android')!;
    const other = sessionCookie(await register(app, 'beto'));
    const del = await app.inject({ method: 'DELETE', url: `/api/auth/sessions/${id}`, headers: { cookie: other } });
    expect(del.statusCode).toBe(404);
    expect(sessionRow('android')).toBeDefined();
  });

  it('a login with only the shell header also gets the Android lifetime', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'user-agent': DESKTOP_UA, 'x-discord2-client': 'android/0.1.0' },
      payload: { username: 'ana', password: 'contraseña-larga' },
    });
    expect(cookieMaxAge(res)).toBe(180 * DAY);
  });

  it('changing the password keeps the Android session lifetime', async () => {
    const cookie = sessionCookie(await login(ANDROID_UA));
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie },
      payload: { currentPassword: 'contraseña-larga', newPassword: 'otra-contraseña-larga' },
    });
    expect(res.statusCode).toBe(200);
    expect(cookieMaxAge(res)).toBe(180 * DAY);
  });
});
