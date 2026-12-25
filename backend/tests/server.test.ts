import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import {
  HANDOFF_MAX_PER_USER,
  HANDOFF_TTL_MS,
  HandoffStore,
  isHandoffNavigation,
  sharedCookieDomain,
} from '../src/routes/server.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const PUBLIC = 'https://concord.example.com';
const OLD_HOST = 'yo.example.com:18178';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; K) Discord2Android/2.14.0 (Pixel 6; Android 14)';

describe('Server address and move (PUBLIC_ORIGIN)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  const makeApp = async (publicOrigin: string | null = PUBLIC, overrides: Parameters<typeof testConfig>[0] = {}) => {
    const app = buildApp(testConfig({ publicOrigin, ...overrides }));
    await app.ready();
    apps.push(app);
    return app;
  };

  const cookieFrom = (res: { cookies: Array<{ name: string; value: string }> }) => {
    const c = res.cookies.find((ck) => ck.name === 'd2_session');
    return c ? `d2_session=${c.value}` : null;
  };
  const bindingFrom = (res: { cookies: Array<{ name: string; value: string }> }) => {
    const c = res.cookies.find((ck) => ck.name === 'd2_handoff');
    return c ? `d2_handoff=${c.value}` : null;
  };
  /** Starts a move on the old address: the handoff path and the binding cookie the browser got. */
  const startMove = async (app: FastifyInstance, cookie: string) => {
    const move = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST, cookie } });
    return { path: String(move.headers.location).slice(PUBLIC.length), binding: bindingFrom(move), move };
  };
  const land = (app: FastifyInstance, path: string, headers: Record<string, string>) =>
    app.inject({ method: 'GET', url: path, headers: { host: 'concord.example.com', ...headers } });

  it('says where the site lives, publicly and with CORS', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/server' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: 'Concord', publicOrigin: PUBLIC });
    expect(typeof res.json().livekitUrl === 'string' || res.json().livekitUrl === null).toBe(true);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    const none = await makeApp(null);
    expect((await none.inject({ method: 'GET', url: '/api/server' })).json()).toMatchObject({ name: 'Concord', publicOrigin: null });
  });

  it('moves a signed-in client to the public origin keeping the same session', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const move = await app.inject({ method: 'GET', url: '/api/server/move', headers: { host: OLD_HOST, cookie } });
    expect(move.statusCode).toBe(302);
    const location = String(move.headers.location);
    expect(location).toMatch(/^https:\/\/concord\.example\.com\/api\/auth\/handoff\?token=[\w-]{20,}$/);

    const path = location.slice(PUBLIC.length);
    const binding = move.cookies.find((c) => c.name === 'd2_handoff');
    expect(binding).toMatchObject({ domain: 'example.com', path: '/api/auth/handoff', httpOnly: true, maxAge: 60 });
    const landed = await app.inject({
      method: 'GET',
      url: path,
      headers: { host: 'concord.example.com', 'sec-fetch-site': 'same-site', cookie: `d2_handoff=${binding!.value}` },
    });
    expect(landed.statusCode).toBe(302);
    expect(landed.headers.location).toBe('/');
    const moved = cookieFrom(landed);
    expect(moved).toBe(cookie);
    // The «known device» mark comes along, so the per-account login brake still lets this browser in.
    expect(landed.cookies.some((c) => c.name === 'd2_known' && /^\d+:/.test(c.value))).toBe(true);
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
    const browser = await app.inject({ method: 'POST', url: '/api/server/handoff', headers: { host: OLD_HOST, cookie } });
    expect(browser.statusCode).toBe(403);
    const res = await app.inject({
      method: 'POST',
      url: '/api/server/handoff',
      headers: { host: OLD_HOST, cookie, 'user-agent': ANDROID_UA },
    });
    expect(res.statusCode).toBe(200);
    const binding = bindingFrom(res);
    expect(binding).not.toBeNull();
    const body = res.json();
    expect(body.origin).toBe(PUBLIC);
    expect(body.next).toMatch(/^\/api\/auth\/handoff\?token=/);
    expect(body.url).toBe(`${PUBLIC}${body.next}`);
    // The shell loads it itself (Sec-Fetch-Site: none) in the same WebView, which has the binding cookie.
    const landed = await land(app, body.next, { 'sec-fetch-site': 'none', cookie: binding! });
    expect(cookieFrom(landed)).toBe(cookie);
    const onPublic = await app.inject({
      method: 'POST',
      url: '/api/server/handoff',
      headers: { host: 'concord.example.com', cookie, 'user-agent': ANDROID_UA },
    });
    expect(onPublic.statusCode).toBe(409);
  });

  it('does not accept a revoked session', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const { path, binding } = await startMove(app, cookie);
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    const res = await land(app, path, { 'sec-fetch-site': 'same-site', cookie: binding! });
    expect(cookieFrom(res)).toBeNull();
  });

  it('a code only works in the browser that asked for it (login CSRF, stolen codes)', async () => {
    const app = await makeApp();
    const mallory = await registerAndGetCookie(app, 'mallory');
    const { path } = await startMove(app, mallory);
    // Mallory pastes her link in the chat: the victim's browser has no binding cookie for it.
    const victim = await land(app, path, { 'sec-fetch-site': 'same-site' });
    expect(cookieFrom(victim)).toBeNull();
    // And the code is spent: not even Mallory's browser can use it now.
    const later = await startMove(app, mallory);
    const wrong = await land(app, later.path, { 'sec-fetch-site': 'same-site', cookie: 'd2_handoff=not-the-right-one' });
    expect(cookieFrom(wrong)).toBeNull();
  });

  it('refuses navigations that are never a move: same-origin links and requests without Fetch Metadata', async () => {
    const app = await makeApp();
    const cookie = await registerAndGetCookie(app, 'ana');
    const cases: Array<Record<string, string>> = [{ 'sec-fetch-site': 'same-origin' }, {}, { 'sec-fetch-site': 'cross-site' }];
    for (const headers of cases) {
      const { path, binding } = await startMove(app, cookie);
      const res = await land(app, path, { ...headers, cookie: binding! });
      expect(cookieFrom(res)).toBeNull();
    }
  });

  it('never replaces a valid session of another account already open on the new address', async () => {
    const app = await makeApp();
    const ana = await registerAndGetCookie(app, 'ana');
    const bea = await registerAndGetCookie(app, 'bea');
    const { path, binding } = await startMove(app, ana);
    const res = await land(app, path, { 'sec-fetch-site': 'same-site', cookie: `${bea}; ${binding}` });
    expect(res.headers.location).toBe('/');
    expect(cookieFrom(res)).toBeNull();
    // The same account (an old cookie of ana's) is fine.
    const again = await startMove(app, ana);
    const same = await land(app, again.path, { 'sec-fetch-site': 'same-site', cookie: `${ana}; ${again.binding}` });
    expect(cookieFrom(same)).toBe(ana);
  });

  it('without a shared parent domain, only script navigations and the Android shell count', async () => {
    const app = await makeApp(PUBLIC, { handoffBindCookie: false });
    const cookie = await registerAndGetCookie(app, 'ana');
    const tryWith = async (headers: Record<string, string>) => {
      const { path, binding } = await startMove(app, cookie);
      expect(binding).toBeNull();
      return cookieFrom(await land(app, path, headers));
    };
    expect(await tryWith({ 'sec-fetch-site': 'same-site' })).toBe(cookie);
    expect(await tryWith({ 'sec-fetch-site': 'same-site', 'sec-fetch-user': '?1' })).toBeNull();
    expect(await tryWith({ 'sec-fetch-site': 'none' })).toBe(cookie);
    expect(await tryWith({ 'sec-fetch-site': 'none', 'sec-fetch-user': '?1' })).toBeNull();
    expect(await tryWith({ 'sec-fetch-site': 'none', 'sec-fetch-user': '?1', 'x-discord2-client': 'android/2.14.0' })).toBe(cookie);
  });

  it('a member cannot flush the pending moves of others', async () => {
    const app = await makeApp();
    const ana = await registerAndGetCookie(app, 'ana');
    const mallory = await registerAndGetCookie(app, 'mallory');
    const { path, binding } = await startMove(app, ana);
    for (let i = 0; i < 600; i++) await startMove(app, mallory);
    const res = await land(app, path, { 'sec-fetch-site': 'same-site', cookie: binding! });
    expect(cookieFrom(res)).toBe(ana);
  });
});

describe('Move helpers', () => {
  it('finds where the binding cookie can live', () => {
    expect(sharedCookieDomain('yo.example.com:18178', 'concord.example.com')).toBe('example.com');
    expect(sharedCookieDomain('example.com', 'concord.example.com')).toBe('example.com');
    expect(sharedCookieDomain('yo.example.com:18178', 'yo.example.com')).toBe('');
    expect(sharedCookieDomain('a.example.com', 'b.example.org')).toBeNull();
    expect(sharedCookieDomain('192.168.1.20:8443', 'concord.example.com')).toBeNull();
    expect(sharedCookieDomain('localhost:5173', 'concord.example.com')).toBeNull();
    expect(sharedCookieDomain(undefined, 'concord.example.com')).toBeNull();
  });

  it('tells real moves from planted links by Fetch Metadata', () => {
    expect(isHandoffNavigation({ 'sec-fetch-site': 'same-site' }, false)).toBe(true);
    expect(isHandoffNavigation({ 'sec-fetch-site': 'same-site', 'sec-fetch-user': '?1' }, false)).toBe(false);
    expect(isHandoffNavigation({ 'sec-fetch-site': 'same-site', 'sec-fetch-user': '?1' }, true)).toBe(true);
    expect(isHandoffNavigation({ 'sec-fetch-site': 'same-origin' }, true)).toBe(false);
    expect(isHandoffNavigation({ 'sec-fetch-site': 'cross-site' }, true)).toBe(false);
    expect(isHandoffNavigation({}, true)).toBe(false);
  });
});

describe('HandoffStore', () => {
  it('expires codes and uses each one once', () => {
    let now = 1_000;
    const store = new HandoffStore(() => now);
    const a = store.issue('tok-a', 1).code;
    const b = store.issue('tok-b', 2).code;
    expect(store.consume(a)).toBe('tok-a');
    expect(store.consume(a)).toBeNull();
    now += HANDOFF_TTL_MS + 1;
    expect(store.consume(b)).toBeNull();
    expect(store.consume('nope')).toBeNull();
  });

  it('needs the binding value for a bound code', () => {
    const store = new HandoffStore();
    const bound = store.issue('tok', 1, true);
    expect(store.isBound(bound.code)).toBe(true);
    expect(store.consume(bound.code, null)).toBeNull();
    const again = store.issue('tok', 1, true);
    expect(store.consume(again.code, again.binding)).toBe('tok');
  });

  it(`keeps at most ${HANDOFF_MAX_PER_USER} codes per user, dropping only that user's oldest`, () => {
    const store = new HandoffStore();
    const other = store.issue('other', 2).code;
    const codes = Array.from({ length: HANDOFF_MAX_PER_USER + 1 }, (_, i) => store.issue(`t${i}`, 1).code);
    expect(store.consume(codes[0]!)).toBeNull();
    expect(store.consume(codes[codes.length - 1]!)).toBe(`t${HANDOFF_MAX_PER_USER}`);
    expect(store.consume(other)).toBe('other');
  });
});
