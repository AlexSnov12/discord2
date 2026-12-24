import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { UPLOAD_CHUNK_BYTES, UPLOADS_PER_USER } from '../src/routes/fileUploads.js';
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

  async function setup(maxFileBytes = 1024 * 1024) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-chunks-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, maxFileBytes }));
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
});
