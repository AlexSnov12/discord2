import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { register, sessionCookie, testConfig } from './helpers.js';

/**
 * The session is checked in `onRequest`, before the body is parsed: an anonymous client gets 401
 * without the server buffering its (possibly huge) body. Were the check still a `preHandler`,
 * these oversized bodies would be refused by the parser first (413).
 */
describe('authentication before the body is read', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-authbody-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir }));
    await app.ready();
    apps.push(app);
    return app;
  }

  const big = (bytes: number) => Buffer.alloc(bytes, 1);

  it.each([
    ['POST', '/api/stickers/personal', 2 * 1024 * 1024],
    ['POST', '/api/stickers/packs', 12 * 1024 * 1024],
    ['POST', '/api/stickers/video/upload', 30 * 1024 * 1024],
    ['PUT', '/api/whiteboard/files/abcdef0123456789', 6 * 1024 * 1024],
  ] as const)('%s %s answers 401 to an anonymous oversized body', async (method, url, bytes) => {
    const app = await setup();
    const res = await app.inject({ method, url, headers: { 'content-type': 'application/octet-stream' }, payload: big(bytes) });
    expect(res.statusCode).toBe(401);
  });

  it('refuses anonymous oversized JSON with 401, not 413', async () => {
    const app = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/playlists/queue',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ name: 'x', tracks: [{ url: 'https://a.b/' + 'x'.repeat(7 * 1024 * 1024) }] }),
    });
    expect(res.statusCode).toBe(401);
  });

  it('still applies the body limit to signed-in users', async () => {
    const app = await setup();
    const cookie = sessionCookie(await register(app, 'ana'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/stickers/personal',
      headers: { cookie, 'content-type': 'application/octet-stream' },
      payload: big(2 * 1024 * 1024),
    });
    expect(res.statusCode).toBe(413);
  });

  it('keeps public routes public and admin routes admin-only', async () => {
    const app = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/brand' })).statusCode).toBe(200);
    await register(app, 'ana'); // first user: admin
    const bob = sessionCookie(await register(app, 'bob'));
    expect((await app.inject({ method: 'GET', url: '/api/diagnostics', headers: { cookie: bob } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: bob } })).statusCode).toBe(200);
  });
});
