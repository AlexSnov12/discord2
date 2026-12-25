import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { register, sessionCookie, testConfig } from './helpers.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('Chat image uploads (permanent)', () => {
  const apps: FastifyInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setup() {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-img-'));
    tempDirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir }));
    await app.ready();
    apps.push(app);
    const cookie = sessionCookie(await register(app, 'ana'));
    return { app, cookie, filesDir };
  }

  it('requires authentication and validates image format', async () => {
    const { app, cookie } = await setup();
    expect(
      (await app.inject({ method: 'POST', url: '/api/uploads', payload: { dataUrl: TINY_PNG } })).statusCode,
    ).toBe(401);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie },
      payload: { dataUrl: 'data:text/plain;base64,SGVsbG8=' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/uploads/aaaaaaaa-bbbb' })).statusCode).toBe(401);
  });

  it('stores images permanently in the files directory (channel folder) and serves them inline', async () => {
    const { app, cookie, filesDir } = await setup();
    const channel = app.db.prepare("SELECT id, name FROM channels WHERE type='text' LIMIT 1").get() as {
      id: number;
      name: string;
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie },
      payload: { dataUrl: TINY_PNG, channelId: channel.id },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { url: string; expiresAt?: number };
    expect(body.url).toMatch(/^\/api\/uploads\/[a-f0-9-]+$/i);
    expect(body.expiresAt).toBeUndefined();
    expect(readdirSync(join(filesDir, channel.name.replace(/[^\p{L}\p{N}_-]+/gu, '-')))).toHaveLength(1);

    const fetched = await app.inject({ method: 'GET', url: body.url, headers: { cookie } });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.headers['content-type']).toBe('image/png');
    expect(fetched.headers['x-content-type-options']).toBe('nosniff');
    expect(fetched.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
  });

  it('never deletes images: no expiry column is consulted and old rows stay readable', async () => {
    const { app, cookie } = await setup();
    const legacyDir = mkdtempSync(join(tmpdir(), 'd2-legacy-'));
    tempDirs.push(legacyDir);
    const legacyFile = join(legacyDir, 'old.png');
    writeFileSync(legacyFile, Buffer.from(TINY_PNG.split(',')[1]!, 'base64'));
    const user = app.db.prepare('SELECT id FROM users LIMIT 1').get() as { id: number };
    // A legacy row whose old 24 h expiry passed long ago.
    app.db
      .prepare('INSERT INTO chat_uploads (id, mime_type, file_path, user_id, created_at, expires_at) VALUES (?,?,?,?,?,?)')
      .run('11111111-2222', 'image/png', legacyFile, user.id, 1, 2);
    const res = await app.inject({ method: 'GET', url: '/api/uploads/11111111-2222', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(existsSync(legacyFile)).toBe(true);
  });

  it('does not serve non-image stored files through the inline route', async () => {
    const { app, cookie, filesDir } = await setup();
    mkdirSync(join(filesDir, 'x'), { recursive: true });
    const res = await app.inject({
      method: 'POST',
      url: '/api/files?name=a.html',
      headers: { cookie, 'content-type': 'application/octet-stream' },
      payload: '<script>1</script>',
    });
    const { id } = res.json() as { id: string };
    expect((await app.inject({ method: 'GET', url: `/api/uploads/${id}`, headers: { cookie } })).statusCode).toBe(404);
  });
});
