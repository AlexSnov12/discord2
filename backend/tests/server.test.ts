import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { HANDOFF_TTL_MS, HandoffStore } from '../src/routes/server.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const PUBLIC = 'https://concord.example.com';
const OLD_HOST = 'yo.example.com:18178';

describe('Server address and move (PUBLIC_ORIGIN)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  const makeApp = async (publicOrigin: string | null = PUBLIC) => {
    const app = buildApp(testConfig({ publicOrigin }));
    await app.ready();
    apps.push(app);
    return app;
  };

  const cookieFrom = (res: { cookies: Array<{ name: string; value: string }> }) => {
    const c = res.cookies.find((ck) => ck.name === 'd2_session');
    return c ? `d2_session=${c.value}` : null;
  };

  it('says where the site lives, publicly and with CORS', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/server' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Concord', publicOrigin: PUBLIC });
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const none = await makeApp(null);
    expect((await none.inject({ method: 'GET', url: '/api/server' })).json()).toEqual({ name: 'Concord', publicOrigin: null });
  });

  it('moves a signed-in client to the public origin keeping the same session', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const move = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST, cookie } });
    expect(move.statusCode).toBe(302);
    const location = String(move.headers.location);
    expect(location).toMatch(/^https:\/\/concord\.example\.com\/api\/auth\/handoff\?token=[\w-]{20,}$/);

    const path = location.slice(PUBLIC.length);
    const landed = await app.inject({
      method: 'GET',
      url: path,
      headers: { host: 'concord.example.com', 'sec-fetch-site': 'same-site' },
    });
    expect(landed.statusCode).toBe(302);
    expect(landed.headers.location).toBe('/');
    const moved = cookieFrom(landed);
    expect(moved).toBe(cookie);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: moved! } });
    expect(me.statusCode).toBe(200);
    expect(me.json().username).toBe('ana');

    // One use only.
    const again = await app.inject({ method: 'GET', url: path, headers: { host: 'concord.example.com' } });
    expect(again.headers.location).toBe('/');
    expect(cookieFrom(again)).toBeNull();
  });

  it('sends a client without a session straight to the public origin', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST } });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${PUBLIC}/`);
  });

  it('never loops: on the public origin, or without PUBLIC_ORIGIN, the move goes home', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const here = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: 'concord.example.com', cookie } });
    expect(here.headers.location).toBe('/');
    const unset = await makeApp(null);
    expect((await unset.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST } })).headers.location).toBe('/');
  });

  it('refuses a handoff link planted on another site', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const move = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST, cookie } });
    const path = String(move.headers.location).slice(PUBLIC.length);
    const res = await app.inject({ method: 'GET', url: path, headers: { host: 'concord.example.com', 'sec-fetch-site': 'cross-site' } });
    expect(res.headers.location).toBe('/');
    expect(cookieFrom(res)).toBeNull();
  });

  it('gives the Android app the handoff link (signed in only)', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    expect((await app.inject({ method: 'POST', url: '/api/server/handoff', headers: { host: OLD_HOST } })).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/api/server/handoff', headers: { host: OLD_HOST, cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.origin).toBe(PUBLIC);
    expect(body.next).toMatch(/^\/api\/auth\/handoff\?token=/);
    expect(body.url).toBe(`${PUBLIC}${body.next}`);
    const onPublic = await app.inject({ method: 'POST', url: '/api/server/handoff', headers: { host: 'concord.example.com', cookie } });
    expect(onPublic.statusCode).toBe(409);
  });

  it('does not accept a revoked session', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const move = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST, cookie } });
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    const path = String(move.headers.location).slice(PUBLIC.length);
    const res = await app.inject({ method: 'GET', url: path, headers: { host: 'concord.example.com' } });
    expect(cookieFrom(res)).toBeNull();
  });
});

describe('HandoffStore', () => {
  it('expires codes and uses each one once', () => {
    let now = 1_000;
    const store = new HandoffStore(() => now);
    const a = store.issue('tok-a');
    const b = store.issue('tok-b');
    expect(store.consume(a)).toBe('tok-a');
    expect(store.consume(a)).toBeNull();
    now += HANDOFF_TTL_MS + 1;
    expect(store.consume(b)).toBeNull();
    expect(store.consume('nope')).toBeNull();
  });
});
