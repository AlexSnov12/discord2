import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { cleanupExpiredUploads, UPLOAD_TTL_MS } from '../src/routes/uploads.js';
import { register, sessionCookie, testConfig } from './helpers.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('Chat image uploads (24h TTL)', () => {
  const apps: FastifyInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()?.close();
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('requires authentication and validates image format', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-up-'));
    tempDirs.push(dir);
    const app = buildApp(testConfig({ uploadsDir: dir }));
    await app.ready();
    apps.push(app);

    expect(
      (await app.inject({ method: 'POST', url: '/api/uploads', payload: { dataUrl: TINY_PNG } }))
        .statusCode,
    ).toBe(401);

    const cookie = sessionCookie(await register(app, 'ana'));
    const bad = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie },
      payload: { dataUrl: 'data:text/plain;base64,SGVsbG8=' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('uploads, serves, and auto-expires images after 24 hours', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-up-'));
    tempDirs.push(dir);
    const app = buildApp(testConfig({ uploadsDir: dir }));
    await app.ready();
    apps.push(app);
    const cookie = sessionCookie(await register(app, 'ana'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie },
      payload: { dataUrl: TINY_PNG },
    });
    expect(res.statusCode).toBe(201);
    const { url, expiresAt } = res.json() as { url: string; expiresAt: number };
    expect(url).toMatch(/^\/api\/uploads\/[a-f0-9-]+$/i);
    expect(expiresAt).toBeGreaterThan(Date.now() + UPLOAD_TTL_MS - 10_000);

    const fetched = await app.inject({ method: 'GET', url, headers: { cookie } });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers['content-type']).toBe('image/png');

    // Simulate 24h + 1ms passing
    const removed = cleanupExpiredUploads(app.db, expiresAt + 1);
    expect(removed).toBe(1);

    const afterExpiry = await app.inject({ method: 'GET', url, headers: { cookie } });
    expect(afterExpiry.statusCode).toBe(404);
  });
});
