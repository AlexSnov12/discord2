import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { DEFAULT_BRAND, validateBrand } from '../src/brand.js';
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

  it('serves the default brand publicly, without a session', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/brand' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ word: 'Panas', tagline: 'Esta vez es personal' });
    expect(DEFAULT_BRAND.word).toBe('Panas');
  });

  it('rejects writes without a session (401) and from members (403)', async () => {
    const { app, member } = await makeApp();
    expect((await put(app, { word: 'Hackers' })).statusCode).toBe(401);
    expect((await put(app, { word: 'Hackers' }, member)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/brand' })).json().word).toBe('Panas');
  });

  it('lets the admin change the word and tagline, normalizing whitespace', async () => {
    const { app, admin } = await makeApp();
    const res = await put(app, { word: '  Compas  del   Barrio ', tagline: ' Rebobina  y dale ' }, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ word: 'Compas del Barrio', tagline: 'Rebobina y dale' });
    expect((await app.inject({ method: 'GET', url: '/api/brand' })).json()).toEqual({
      word: 'Compas del Barrio',
      tagline: 'Rebobina y dale',
    });
  });

  it('keeps the other field when only one is sent and allows an empty tagline', async () => {
    const { app, admin } = await makeApp();
    expect((await put(app, { tagline: '' }, admin)).json()).toEqual({ word: 'Panas', tagline: '' });
    expect((await put(app, { word: 'Ñeros' }, admin)).json()).toEqual({ word: 'Ñeros', tagline: '' });
  });

  it.each([
    [{ word: '' }, 'vacía'],
    [{ word: '   ' }, 'vacía'],
    [{ word: 'x'.repeat(25) }, '24'],
    [{ word: '<script>' }, 'letras'],
    [{ word: 'Panas\n2' }, 'letras'],
    [{ word: '-Panas' }, 'letras'],
    [{ word: 'Pa​nas' }, 'letras'],
    [{ tagline: 'y'.repeat(61) }, '60'],
    [{ tagline: 'hola <b>' }, 'subtítulo'],
    [{ tagline: 'línea\notra' }, 'subtítulo'],
  ])('rejects invalid input %j', async (payload, fragment) => {
    const { app, admin } = await makeApp();
    const res = await put(app, payload, admin);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain(fragment);
  });

  it('ignores unknown fields and rejects non-text values', async () => {
    const { app, admin } = await makeApp();
    const res = await put(app, { word: 'Vagos', color: 'red' }, admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ word: 'Vagos', tagline: 'Esta vez es personal' });
    expect((await put(app, { word: { nested: true } }, admin)).statusCode).toBe(400);
  });

  it('accepts accents, digits and joiners in the word', () => {
    for (const word of ['Ñeros', 'Pibes 2000', 'Rock & Roll', "O'Brien", 'Kpop-ers', 'Çà']) {
      expect(validateBrand({ word }, DEFAULT_BRAND).ok).toBe(true);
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
    expect(hello.brand).toEqual({ word: 'Panas', tagline: 'Esta vez es personal' });

    const res = await put(app, { word: 'Vagos', tagline: 'Lado B' }, admin);
    expect(res.statusCode).toBe(200);
    expect(await update).toEqual({ word: 'Vagos', tagline: 'Lado B' });
  });
});
