import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { APP_NAME, DEFAULT_TAGLINE, validateBrand } from '../src/brand.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

describe('Brand API', () => {
  const apps: FastifyInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    while (apps.length) await apps.pop()?.close();
  });

  const makeApp = async () => {
    const app = buildApp(testConfig());
    await app.ready();
    apps.push(app);
    const admin = await registerAndGetCookie(app, 'ana'); // first user is admin
    const member = await registerAndGetCookie(app, 'beto');
    return { app, admin, member };
  };

  const put = (app: FastifyInstance, payload: unknown, cookie?: string) =>
    app.inject({ method: 'PUT', url: '/api/brand', payload: payload as object, headers: cookie ? { cookie } : {} });

  it('serves the fixed name and the default tagline publicly, without a session', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/brand' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Concord', tagline: DEFAULT_TAGLINE });
    expect(APP_NAME).toBe('Concord');
  });

  it('rejects writes without a session (401) and from members (403)', async () => {
    const { app, member } = await makeApp();
    expect((await put(app, { tagline: 'Hackers' })).statusCode).toBe(401);
    expect((await put(app, { tagline: 'Hackers' }, member)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/brand' })).json().tagline).toBe(DEFAULT_TAGLINE);
  });

  it('lets the admin change the tagline, normalizing whitespace, and allows an empty one', async () => {
    const { app, admin } = await makeApp();
    const res = await put(app, { tagline: ' Rebobina  y dale ' }, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Concord', tagline: 'Rebobina y dale' });
    expect((await app.inject({ method: 'GET', url: '/api/brand' })).json()).toEqual({ name: 'Concord', tagline: 'Rebobina y dale' });
    expect((await put(app, { tagline: '' }, admin)).json()).toEqual({ name: 'Concord', tagline: '' });
  });

  it('never lets the name change: the old «word» field (Yo y los X) is ignored', async () => {
    const { app, admin } = await makeApp();
    const res = await put(app, { word: 'Vagos', name: 'Otro', color: 'red' }, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ name: 'Concord', tagline: DEFAULT_TAGLINE });
  });

  it.each([
    [{ tagline: 'y'.repeat(61) }, '60'],
    [{ tagline: 'hola <b>' }, 'subtítulo'],
    [{ tagline: 'línea\notra' }, 'subtítulo'],
    [{ tagline: { nested: true } }, ''],
  ])('rejects invalid input %j', async (payload, fragment) => {
    const { app, admin } = await makeApp();
    const res = await put(app, payload, admin);
    expect(res.statusCode).toBe(400);
    expect(String(res.json().error ?? res.json().message)).toContain(fragment);
  });

  it('accepts accents and symbols in the tagline', () => {
    for (const tagline of ['Ñeros del barrio', 'Rock & Roll 2000', "O'Brien y cía."]) {
      expect(validateBrand({ tagline }, { name: APP_NAME, tagline: '' }).ok).toBe(true);
    }
  });

  it('broadcasts brand:updated to every connected client', async () => {
    const app = buildApp(testConfig());
    await app.listen({ port: 0, host: '127.0.0.1' });
    apps.push(app);
    const admin = await registerAndGetCookie(app, 'ana');
    const member = await registerAndGetCookie(app, 'beto');
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { cookie: member } });
    sockets.push(ws);
    const update = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no brand:updated')), 3000);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'brand:updated') {
          clearTimeout(timer);
          resolve(msg.brand);
        }
      });
    });
    const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'hello') resolve(msg);
      });
      ws.once('error', reject);
    });
    // The handshake carries the current brand, so reconnecting clients catch up.
    expect(hello.brand).toEqual({ name: 'Concord', tagline: DEFAULT_TAGLINE });

    const res = await put(app, { tagline: 'Lado B' }, admin);
    expect(res.statusCode).toBe(200);
    expect(await update).toEqual({ name: 'Concord', tagline: 'Lado B' });
  });
});
