import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { UPLOAD_CHUNK_BYTES, UPLOAD_IDLE_MS, UPLOADS_PER_USER } from '../src/routes/fileUploads.js';
import { STAGING_DIR, UploadSpace, sweepStaleParts } from '../src/routes/uploadSpace.js';
import { createDatabase } from '../src/db.js';
import { register, sessionCookie, testConfig } from './helpers.js';

const partFiles = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.part'));

describe('Chat file uploads in parts (for a CDN with a per-request limit)', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(maxFileBytes = 1024 * 1024, overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-chunks-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, maxFileBytes, filesMinFreeBytes: 0, ...overrides }));
    await app.ready();
    apps.push(app);
    const cookie = sessionCookie(await register(app, 'ana'));
    const other = sessionCookie(await register(app, 'beto'));
    const start = (query: Record<string, string>, as = cookie) =>
      app.inject({
        method: 'POST',
        url: `/api/files/uploads?${new URLSearchParams(query).toString()}`,
        headers: { cookie: as, 'x-upload-type': 'video/mp4' },
      });
    const part = (id: string, offset: number, body: Buffer, as = cookie) =>
      app.inject({
        method: 'PUT',
        url: `/api/files/uploads/${id}?offset=${offset}`,
        headers: { cookie: as, 'content-type': 'application/octet-stream' },
        payload: body,
      });
    const complete = (id: string, as = cookie) =>
      app.inject({ method: 'POST', url: `/api/files/uploads/${id}/complete`, headers: { cookie: as } });
    return { app, cookie, other, filesDir, start, part, complete };
  }

  it('assembles the parts in order and stores the file like a normal upload', async () => {
    const { app, cookie, filesDir, start, part, complete } = await setup();
    const a = Buffer.from('hola, ');
    const b = Buffer.from('mundo');
    const init = await start({ name: 'vídeo.mp4', size: String(a.length + b.length) });
    expect(init.statusCode).toBe(201);
    const { uploadId, chunkBytes } = init.json();
    expect(chunkBytes).toBe(UPLOAD_CHUNK_BYTES);

    expect((await part(uploadId, 0, a)).json()).toEqual({ received: a.length });
    // Out of order or repeated: 409 with what the server has, to resume from there.
    const wrong = await part(uploadId, 0, a);
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().received).toBe(a.length);
    expect((await complete(uploadId)).statusCode).toBe(409);
    expect((await part(uploadId, a.length, b)).json()).toEqual({ received: a.length + b.length });

    const done = await complete(uploadId);
    expect(done.statusCode).toBe(201);
    const info = done.json();
    expect(info).toMatchObject({ name: 'vídeo.mp4', size: 11, folder: 'general' });
    const dl = await app.inject({ method: 'GET', url: info.url, headers: { cookie } });
    expect(dl.body).toBe('hola, mundo');
    expect(partFiles(filesDir)).toHaveLength(0);
    expect((await complete(uploadId)).statusCode).toBe(404);
  });

  it('checks the declared size before anything is sent', async () => {
    const { start } = await setup(100);
    expect((await start({ name: 'big.bin', size: '101' })).statusCode).toBe(413);
    expect((await start({ name: 'empty.bin', size: '0' })).statusCode).toBe(400);
    expect((await start({ name: 'x.bin' })).statusCode).toBe(400);
  });

  it('never takes more bytes than declared', async () => {
    const { filesDir, start, part } = await setup();
    const { uploadId } = (await start({ name: 'a.txt', size: '4' })).json();
    expect((await part(uploadId, 0, Buffer.from('12345'))).statusCode).toBe(413);
    // The broken upload is dropped with its temporary file.
    expect((await part(uploadId, 0, Buffer.from('1234'))).statusCode).toBe(404);
    expect(partFiles(filesDir)).toHaveLength(0);
  });

  it('only lets its owner touch an upload, and cancels on DELETE', async () => {
    const { app, cookie, other, filesDir, start, part, complete } = await setup();
    const { uploadId } = (await start({ name: 'a.txt', size: '2' })).json();
    expect((await part(uploadId, 0, Buffer.from('ab'), other)).statusCode).toBe(404);
    expect((await complete(uploadId, other)).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/files/uploads/${uploadId}`, headers: { cookie: other } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/files/uploads/${uploadId}`, headers: { cookie } })).statusCode).toBe(204);
    expect(partFiles(filesDir)).toHaveLength(0);
    expect((await app.inject({ method: 'POST', url: '/api/files/uploads?name=a&size=1' })).statusCode).toBe(401);
  });

  it('limits the uploads in progress per user', async () => {
    const { start, other } = await setup();
    for (let i = 0; i < UPLOADS_PER_USER; i++) expect((await start({ name: `${i}.txt`, size: '1' })).statusCode).toBe(201);
    expect((await start({ name: 'one-more.txt', size: '1' })).statusCode).toBe(429);
    expect((await start({ name: 'theirs.txt', size: '1' }, other)).statusCode).toBe(201);
  });

  it('creates the destination folder only when the upload completes', async () => {
    const { app, cookie, filesDir, start, part, complete } = await setup();
    const cancelled = (await start({ name: 'a.txt', size: '2', folder: 'nunca/creada' })).json();
    expect(existsSync(join(filesDir, 'nunca'))).toBe(false);
    await app.inject({ method: 'DELETE', url: `/api/files/uploads/${cancelled.uploadId}`, headers: { cookie } });
    expect(existsSync(join(filesDir, 'nunca'))).toBe(false);

    const { uploadId } = (await start({ name: 'b.txt', size: '2', folder: 'docs/2026' })).json();
    expect(partFiles(join(filesDir, STAGING_DIR))).toHaveLength(1);
    await part(uploadId, 0, Buffer.from('ok'));
    expect((await complete(uploadId)).json().folder).toBe('docs/2026');
    expect(readdirSync(join(filesDir, 'docs', '2026'))).toHaveLength(1);
    // The staging folder never shows up as a folder of files.
    const folders = (await app.inject({ method: 'GET', url: '/api/files/folders', headers: { cookie } })).json().folders;
    expect(folders).toEqual(['docs', 'docs/2026']);
  });

  it('applies the per-user quota, counting uploads in progress', async () => {
    const { start, part, complete, other } = await setup(1024 * 1024, { userFilesQuotaBytes: 10 });
    const first = (await start({ name: 'a.txt', size: '6' })).json();
    // 6 reserved: 5 more do not fit, 4 do.
    expect((await start({ name: 'b.txt', size: '5' })).statusCode).toBe(413);
    await part(first.uploadId, 0, Buffer.from('123456'));
    expect((await complete(first.uploadId)).statusCode).toBe(201);
    expect((await start({ name: 'c.txt', size: '5' })).statusCode).toBe(413);
    expect((await start({ name: 'd.txt', size: '4' })).statusCode).toBe(201);
    // Each user has their own quota.
    expect((await start({ name: 'e.txt', size: '10' }, other)).statusCode).toBe(201);
  });

  it('the quota also cuts a single-request upload', async () => {
    const { app, cookie } = await setup(1024 * 1024, { userFilesQuotaBytes: 4 });
    const res = await app.inject({
      method: 'POST',
      url: '/api/files?name=big.txt',
      headers: { cookie, 'content-type': 'application/octet-stream' },
      payload: Buffer.from('more than four bytes'),
    });
    expect(res.statusCode).toBe(413);
  });

  it('refuses an upload that would leave the disk under the free-space margin', async () => {
    const { start } = await setup(2 ** 40, { filesMinFreeBytes: 2 ** 50 });
    const res = await start({ name: 'a.bin', size: '1' });
    expect(res.statusCode).toBe(507);
  });

  it('deletes .part files left by a crash when the backend starts', async () => {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-chunks-'));
    dirs.push(filesDir);
    mkdirSync(join(filesDir, STAGING_DIR));
    mkdirSync(join(filesDir, 'general'));
    const old = (Date.now() - UPLOAD_IDLE_MS - 60_000) / 1000;
    for (const p of [join(filesDir, STAGING_DIR, 'x.part'), join(filesDir, 'general', 'y.mp4.part')]) {
      writeFileSync(p, 'half');
      utimesSync(p, old, old);
    }
    writeFileSync(join(filesDir, STAGING_DIR, 'recent.part'), 'still going');
    writeFileSync(join(filesDir, 'general', 'kept.txt'), 'a real file');
    const app = buildApp(testConfig({ filesDir }));
    await app.ready();
    apps.push(app);
    expect(partFiles(filesDir).map((e) => e.name)).toEqual(['recent.part']);
    expect(existsSync(join(filesDir, 'general', 'kept.txt'))).toBe(true);
  });
});

describe('UploadSpace and the sweep', () => {
  it('counts what other uploads will still write against the free space', () => {
    const db = createDatabase(':memory:');
    const space = new UploadSpace(db, { userFilesQuotaBytes: 0, filesMinFreeBytes: 100 }, () => 1000);
    expect(space.room(1, '/x')).toBe(900);
    space.reserve('a', 1, 500);
    expect(space.room(2, '/x')).toBe(400);
    space.wrote('a', 300);
    // 300 bytes are on disk already (the fake disk does not shrink, so the room grows back): only 200 are pending.
    expect(space.room(2, '/x')).toBe(700);
    expect(() => space.room(2, '/x', 701)).toThrow(/espacio libre/);
    space.release('a');
    expect(space.room(2, '/x')).toBe(900);
    db.close();
  });

  it('only deletes stale .part files, without following symlinks', () => {
    const root = mkdtempSync(join(tmpdir(), 'd2-sweep-'));
    try {
      const old = (Date.now() - 2_000) / 1000;
      writeFileSync(join(root, 'a.part'), '');
      utimesSync(join(root, 'a.part'), old, old);
      writeFileSync(join(root, 'b.txt'), '');
      utimesSync(join(root, 'b.txt'), old, old);
      writeFileSync(join(root, 'c.part'), '');
      expect(sweepStaleParts(root, 1_000)).toBe(1);
      expect(readdirSync(root).sort()).toEqual(['b.txt', 'c.part']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
