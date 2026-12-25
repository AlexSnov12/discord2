import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { isAllowedStateChange } from '../src/csrf.js';
import { SHARED_HOST_TTL_MS, checkSharedMediaUrls, dnsResolver, isSafeThumbnailUrl, validateSharedMediaUrl } from '../src/urls.js';
import { verifyToken } from '../src/auth.js';
import type { DB } from '../src/db.js';
import { INVITE, registerAndGetCookie, testConfig } from './helpers.js';

const ORIGIN = 'https://yo.example.com:8443';
const HOST = 'yo.example.com:8443';

function cookieOf(res: LightMyRequestResponse, name: string): string | undefined {
  return res.cookies.find((c) => c.name === name)?.value;
}

describe('configuración', () => {
  const base = {
    JWT_SECRET: 'test-secret-that-is-long-enough-123',
    SERVER_INVITE_CODE: 'x',
    LIVEKIT_API_KEY: 'k',
    LIVEKIT_API_SECRET: 's',
  };
  it('TRUST_PROXY: por defecto solo loopback (Caddy); números = saltos; true/false tal cual; lista tal cual', () => {
    expect(loadConfig(base).trustProxy).toBe('loopback');
    expect(loadConfig({ ...base, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(loadConfig({ ...base, TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ ...base, TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: '127.0.0.1,10.0.0.0/8' }).trustProxy).toBe('127.0.0.1,10.0.0.0/8');
  });
  it('tokens de LiveKit cortos por defecto y límite de sockets por usuario', () => {
    expect(loadConfig(base).livekitTokenTtlSec).toBe(900);
    expect(loadConfig(base).wsMaxConnectionsPerUser).toBe(16);
    expect(() => loadConfig({ ...base, LIVEKIT_TOKEN_TTL_SEC: '5' })).toThrow(/LIVEKIT_TOKEN_TTL_SEC/);
  });
});

describe('IP del cliente tras el proxy', () => {
  let app: FastifyInstance;
  afterEach(async () => app?.close());

  const ipSeen = async (trustProxy: AppConfig['trustProxy'], remoteAddress: string, xff: string) => {
    app = buildApp(testConfig({ trustProxy }), ':memory:');
    app.get('/api/ip-de-prueba', async (request) => ({ ip: request.ip }));
    const res = await app.inject({ method: 'GET', url: '/api/ip-de-prueba', remoteAddress, headers: { 'x-forwarded-for': xff } });
    await app.close();
    return (res.json() as { ip: string }).ip;
  };

  it('solo se fía de X-Forwarded-For si la conexión viene de loopback (Caddy)', async () => {
    // Caddy añade la IP real al final; lo que el cliente inventó queda a la izquierda.
    expect(await ipSeen('loopback', '127.0.0.1', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
    // Otro contenedor de la red que habla directo con el backend no puede elegir su IP.
    expect(await ipSeen('loopback', '172.19.0.5', '203.0.113.9')).toBe('172.19.0.5');
  });

  it('con un número de saltos toma solo el último añadido', async () => {
    expect(await ipSeen(1, '127.0.0.1', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
  });
});

describe('CSRF entre subdominios', () => {
  const req = (method: string, headers: Record<string, string>) => ({ method, headers: { host: HOST, ...headers } });

  it('deja pasar lo del propio origen, de ALLOWED_ORIGINS y los clientes nativos sin Origin', () => {
    expect(isAllowedStateChange(req('POST', { origin: ORIGIN }), [])).toBe(true);
    expect(isAllowedStateChange(req('POST', { origin: 'https://viejo.duckdns.org:8443' }), ['https://viejo.duckdns.org:8443'])).toBe(true);
    expect(isAllowedStateChange(req('POST', {}), [])).toBe(true); // CallService de Android, scripts
    expect(isAllowedStateChange(req('POST', { 'sec-fetch-site': 'same-origin' }), [])).toBe(true);
    expect(isAllowedStateChange(req('GET', { origin: 'https://evil.example.com' }), [])).toBe(true);
  });

  it('rechaza subdominios hermanos, otros sitios y Origin null', () => {
    expect(isAllowedStateChange(req('POST', { origin: 'https://files.example.com' }), [])).toBe(false);
    expect(isAllowedStateChange(req('DELETE', { origin: 'https://yo.example.com' }), [])).toBe(false); // otro puerto
    expect(isAllowedStateChange(req('POST', { origin: 'null' }), [])).toBe(false);
    expect(isAllowedStateChange(req('POST', { 'sec-fetch-site': 'same-site' }), [])).toBe(false);
    expect(isAllowedStateChange(req('POST', { 'sec-fetch-site': 'cross-site' }), [])).toBe(false);
  });

  it('en la app: 403 a un POST desde un subdominio hermano, aunque lleve la cookie', async () => {
    const app = buildApp(testConfig(), ':memory:');
    try {
      const cookie = await registerAndGetCookie(app, 'ana');
      const evil = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie, host: HOST, origin: 'https://files.example.com', 'content-type': 'text/plain' },
        payload: 'x',
      });
      expect(evil.statusCode).toBe(403);
      const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(200);
      const own = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, host: HOST, origin: ORIGIN } });
      expect(own.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('cookie de sesión __Host-', () => {
  let app: FastifyInstance;
  afterEach(async () => app?.close());

  it('con cookies Secure usa __Host-d2_session y migra la antigua sin cerrar la sesión', async () => {
    app = buildApp(testConfig({ cookieSecure: true }), ':memory:');
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'ana', password: 'contraseña-larga', inviteCode: INVITE },
    });
    const token = cookieOf(res, '__Host-d2_session');
    expect(token).toBeTruthy();
    const set = res.cookies.find((c) => c.name === '__Host-d2_session')!;
    expect(set).toMatchObject({ secure: true, path: '/', httpOnly: true });
    expect(set.domain).toBeUndefined();

    // Un cliente que aún tiene la cookie antigua sigue dentro y recibe la nueva (mismo token).
    const legacy = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `d2_session=${token}` } });
    expect(legacy.statusCode).toBe(200);
    expect(cookieOf(legacy, '__Host-d2_session')).toBe(token);
    expect(cookieOf(legacy, 'd2_session')).toBe('');
    const ttl = res.cookies.find((c) => c.name === '__Host-d2_session')!.maxAge!;
    const moved = legacy.cookies.find((c) => c.name === '__Host-d2_session')!.maxAge!;
    expect(moved).toBeLessThanOrEqual(ttl);
    expect(moved).toBeGreaterThan(ttl - 60);

    // Si hay de las dos, manda la __Host- (una antigua plantada desde otro subdominio no la tapa).
    const both = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `d2_session=plantada; __Host-d2_session=${token}` },
    });
    expect(both.statusCode).toBe(200);
    expect(verifyToken(token!, testConfig().jwtSecret)?.username).toBe('ana');
  });

  it('con SESSION_COOKIE_LEGACY desactivado la antigua ya no vale', async () => {
    app = buildApp(testConfig({ cookieSecure: true, legacySessionCookie: false }), ':memory:');
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'ana', password: 'contraseña-larga', inviteCode: INVITE },
    });
    const token = cookieOf(res, '__Host-d2_session');
    const legacy = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: `d2_session=${token}` } });
    expect(legacy.statusCode).toBe(401);
  });
});

describe('bloqueo de cuentas por nombre', () => {
  let app: FastifyInstance;
  afterEach(async () => app?.close());

  const login = (password: string, ip: string, cookie?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: ip,
      payload: { username: 'ana', password },
      headers: cookie ? { cookie } : {},
    });

  it('quien llena la cuenta de fallos no bloquea al dueño en un dispositivo donde ya entró', async () => {
    app = buildApp(testConfig({ loginMaxFailuresPerUser: 3, loginMaxFailuresPerIp: 100 }), ':memory:');
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'ana', password: 'contraseña-larga', inviteCode: INVITE },
    });
    const known = `d2_known=${encodeURIComponent(cookieOf(reg, 'd2_known')!)}`;

    for (let i = 0; i < 3; i++) expect((await login('mala-contraseña', '203.0.113.7')).statusCode).toBe(401);
    // Sin la cookie (otro dispositivo): bloqueado, como antes.
    expect((await login('contraseña-larga', '198.51.100.2')).statusCode).toBe(429);
    // Con la cookie de dispositivo conocido: entra.
    expect((await login('contraseña-larga', '198.51.100.2', known)).statusCode).toBe(200);
  });

  it('una cookie de dispositivo conocido de otra cuenta o falsificada no sirve', async () => {
    app = buildApp(testConfig({ loginMaxFailuresPerUser: 2, loginMaxFailuresPerIp: 100 }), ':memory:');
    await app.inject({ method: 'POST', url: '/api/auth/register', payload: { username: 'ana', password: 'contraseña-larga', inviteCode: INVITE } });
    for (let i = 0; i < 2; i++) await login('mala-contraseña', '203.0.113.7');
    expect((await login('contraseña-larga', '198.51.100.2', 'd2_known=1%3Ainventado')).statusCode).toBe(429);
  });
});

describe('playlist: solo enlaces que puedan cargar los navegadores de todos', () => {
  it('validateSharedMediaUrl', () => {
    expect(validateSharedMediaUrl('https://cdn.example.com/a.mp3')?.href).toBe('https://cdn.example.com/a.mp3');
    expect(validateSharedMediaUrl('http://www.youtube.com/watch?v=dQw4w9WgXcQ')).not.toBeNull();
    expect(validateSharedMediaUrl('http://cdn.example.com/a.mp3')).toBeNull();
    expect(validateSharedMediaUrl('https://192.168.1.1/x.mp4')).toBeNull();
    expect(validateSharedMediaUrl('https://localhost/x.mp4')).toBeNull();
    expect(validateSharedMediaUrl('https://router/x.mp4')).toBeNull();
    expect(validateSharedMediaUrl('https://[::1]/x.mp4')).toBeNull();
  });
  it('resuelve el nombre al añadir: fuera los que apuntan a la red local o no resuelven', async () => {
    const table: Record<string, string[]> = {
      '192-168-1-1.nip.io': ['192.168.1.1'],
      'localtest.me': ['127.0.0.1'],
      'mixto.example.com': ['93.184.216.34', '10.0.0.1'],
      'cdn.example.com': ['93.184.216.34'],
      'v6.example.com': ['fe80::1'],
    };
    const lookup = vi.spyOn(dnsResolver, 'lookup').mockImplementation(async (host: string) => {
      const hit = table[host];
      if (!hit) throw new Error(`ENOTFOUND ${host}`);
      return hit;
    });
    try {
      const raws = [
        'https://192-168-1-1.nip.io/x.mp3',
        'https://localtest.me/x.mp3',
        'https://mixto.example.com/x.mp3',
        'https://v6.example.com/x.mp3',
        'https://no-existe.example.com/x.mp3',
        'https://cdn.example.com/a.mp3',
        'https://cdn.example.com/b.mp3',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://192.168.1.1/x.mp3',
      ];
      const out = (await checkSharedMediaUrls(raws, 1_000)).map((u) => u?.href ?? null);
      expect(out).toEqual([null, null, null, null, null, raws[5], raws[6], raws[7], null]);
      // One lookup per host, and the known media sites never need one.
      expect(lookup.mock.calls.map((c) => c[0]).sort()).toEqual(
        ['192-168-1-1.nip.io', 'cdn.example.com', 'localtest.me', 'mixto.example.com', 'no-existe.example.com', 'v6.example.com'],
      );
      // The verdict is reused for a short while, then asked again (a name may be repointed).
      table['cdn.example.com'] = ['10.0.0.9'];
      expect((await checkSharedMediaUrls([raws[5]], 1_000 + SHARED_HOST_TTL_MS - 1))[0]).not.toBeNull();
      expect((await checkSharedMediaUrls([raws[5]], 1_000 + SHARED_HOST_TTL_MS + 1))[0]).toBeNull();
    } finally {
      lookup.mockRestore();
    }
  });
  it('isSafeThumbnailUrl', () => {
    expect(isSafeThumbnailUrl('https://i.ytimg.com/vi/x/mqdefault.jpg')).toBe(true);
    expect(isSafeThumbnailUrl('http://i.ytimg.com/vi/x/mqdefault.jpg')).toBe(false);
    expect(isSafeThumbnailUrl('https://10.0.0.1/x.jpg')).toBe(false);
  });
});

describe('voz y sockets', () => {
  let app: FastifyInstance;
  let db: DB;
  let baseUrl: string;
  const sockets: WebSocket[] = [];
  const twirp: string[] = [];

  const start = async (overrides: Partial<AppConfig> = {}) => {
    // LiveKit falso: lista una sala de voz y acepta las expulsiones.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        twirp.push(String(url).replace(/^.*\/twirp\/livekit\.RoomService\//, ''));
        const voice = db.prepare("SELECT id FROM channels WHERE type = 'voice' LIMIT 1").get() as { id: number };
        const body = String(url).endsWith('ListRooms') ? { rooms: [{ name: `voice-${voice.id}` }] } : {};
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    app = buildApp(testConfig(overrides), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    baseUrl = `ws://127.0.0.1:${address.port}/ws`;
    db = (app as unknown as { db: DB }).db;
  };

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.terminate();
    twirp.length = 0;
    await app?.close();
    vi.unstubAllGlobals();
  });

  const open = (cookie: string) =>
    new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve) => {
      const ws = new WebSocket(baseUrl, { headers: { cookie } });
      sockets.push(ws);
      const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
      ws.once('message', () => resolve({ ws, closed }));
      ws.once('close', () => resolve({ ws, closed }));
    });

  it('rechaza más sockets por usuario de los permitidos (4008)', async () => {
    await start({ wsMaxConnectionsPerUser: 2 });
    const cookie = await registerAndGetCookie(app, 'ana');
    const a = await open(cookie);
    const b = await open(cookie);
    expect(a.ws.readyState).toBe(WebSocket.OPEN);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    const c = await open(cookie);
    expect(await c.closed).toBe(4008);
  });

  it('POST /api/voice/leave: como mucho uno cada pocos segundos por sesión', async () => {
    await start();
    const cookie = await registerAndGetCookie(app, 'ana');
    expect((await app.inject({ method: 'POST', url: '/api/voice/leave', headers: { cookie } })).statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: '/api/voice/leave', headers: { cookie } });
    expect(again.statusCode).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('cerrar una sesión la saca de LiveKit (su token de LiveKit sobrevive a la sesión)', async () => {
    await start();
    const cookie = await registerAndGetCookie(app, 'ana');
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    await vi.waitFor(() => expect(twirp).toContain('RemoveParticipant'));
    expect(twirp[0]).toBe('ListRooms');
  });

  it('cambiar la contraseña saca de LiveKit a las otras sesiones', async () => {
    await start();
    const cookie = await registerAndGetCookie(app, 'ana');
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { cookie },
      payload: { currentPassword: 'contraseña-larga', newPassword: 'otra-contraseña-larga' },
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(twirp).toContain('RemoveParticipant'));
  });

  it('el token de LiveKit dura LIVEKIT_TOKEN_TTL_SEC', async () => {
    await start({ livekitTokenTtlSec: 600 });
    const cookie = await registerAndGetCookie(app, 'ana');
    const voice = db.prepare("SELECT id FROM channels WHERE type = 'voice' LIMIT 1").get() as { id: number };
    const res = await app.inject({ method: 'POST', url: '/api/media/livekit-token', headers: { cookie }, payload: { channelId: voice.id } });
    const { token } = res.json() as { token: string };
    const claims = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as { exp: number; nbf?: number; iat?: number };
    const now = Math.floor(Date.now() / 1000);
    expect(claims.exp - now).toBeGreaterThan(590);
    expect(claims.exp - now).toBeLessThanOrEqual(600);
  });
});
