import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { isInside, sanitizeDiskName, videoSizeFromProbe } from '../src/routes/files.js';
import { loadConfig } from '../src/config.js';
import { register, sessionCookie, testConfig } from './helpers.js';

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).map((e) => join(e.parentPath, e.name));
}

describe('Generic file uploads', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-files-'));
    const outside = mkdtempSync(join(tmpdir(), 'd2-outside-'));
    dirs.push(filesDir, outside);
    const app = buildApp(testConfig({ filesDir, ...overrides }));
    await app.ready();
    apps.push(app);
    const cookie = sessionCookie(await register(app, 'ana'));
    const upload = (query: Record<string, string>, body: Buffer | string, headers: Record<string, string> = {}) =>
      app.inject({
        method: 'POST',
        url: `/api/files?${new URLSearchParams(query).toString()}`,
        headers: { cookie, 'content-type': 'application/octet-stream', ...headers },
        payload: body,
      });
    return { app, cookie, filesDir, outside, upload };
  }

  it('requires authentication on every route', async () => {
    const { app } = await setup();
    for (const [method, url] of [
      ['POST', '/api/files?name=a.txt'],
      ['GET', '/api/files/folders'],
      ['GET', '/api/files/aaaaaaaa-bbbb/meta'],
      ['GET', '/api/files/aaaaaaaa-bbbb'],
    ] as const) {
      expect((await app.inject({ method, url, payload: method === 'POST' ? 'x' : undefined })).statusCode).toBe(401);
    }
  });

  it.each(['evil.html', 'x.svg', 'setup.exe', 'App.AppImage', 'informe final.pdf', 'ñandú ✓.rar'])(
    'stores %s and always serves it as a non-executable attachment',
    async (name) => {
      const { app, cookie, upload } = await setup();
      const content = Buffer.from('<script>alert(1)</script>');
      const res = await upload({ name }, content, { 'content-type': 'text/html' });
      expect(res.statusCode).toBe(201);
      const info = res.json() as { url: string; id: string; size: number; name: string };
      expect(info.size).toBe(content.length);
      expect(info.name).toBe(name);

      const dl = await app.inject({ method: 'GET', url: info.url, headers: { cookie } });
      expect(dl.statusCode).toBe(200);
      expect(dl.headers['content-type']).toBe('application/octet-stream');
      expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''/);
      expect(dl.headers['x-content-type-options']).toBe('nosniff');
      expect(dl.headers['content-security-policy']).toContain('sandbox');
      expect(dl.rawPayload.equals(content)).toBe(true);

      const meta = (await app.inject({ method: 'GET', url: `${info.url}/meta`, headers: { cookie } })).json();
      expect(meta).toMatchObject({ id: info.id, name, size: content.length, folder: 'general' });
    },
  );

  it('keeps hostile names inside the files directory and does not overwrite', async () => {
    const { filesDir, upload } = await setup();
    for (const name of ['../../etc/passwd', '..\\..\\evil.exe', 'a\u0000b.txt', '/abs/olute.txt', 'ü'.repeat(300) + '.zip']) {
      const res = await upload({ name }, 'data');
      expect(res.statusCode, name).toBe(201);
    }
    await upload({ name: 'same.txt' }, 'one');
    await upload({ name: 'same.txt' }, 'two');
    const files = walk(filesDir).filter((p) => p.endsWith('.txt') && p.includes('same'));
    expect(files).toHaveLength(2);
    for (const p of walk(filesDir)) expect(p.startsWith(filesDir)).toBe(true);
    expect(walk(filesDir).some((p) => p.endsWith('.part'))).toBe(false);
    expect((await upload({ name: '' }, 'x')).statusCode).toBe(400);
    expect((await upload({}, 'x')).statusCode).toBe(400);
  });

  it('sanitizes disk names', () => {
    expect(sanitizeDiskName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeDiskName('..\\..\\x.exe')).toBe('x.exe');
    expect(sanitizeDiskName('.bashrc')).toBe('bashrc');
    expect(sanitizeDiskName('a:b*c?.txt')).toBe('a_b_c_.txt');
    expect(sanitizeDiskName('...')).toBe('archivo');
    expect(sanitizeDiskName('a'.repeat(300) + '.pdf').length).toBeLessThanOrEqual(100);
    expect(sanitizeDiskName('a'.repeat(300) + '.pdf').endsWith('.pdf')).toBe(true);
  });

  it.each(['..', '../x', '/abs', 'a//b', 'a/../b', 'a/b/c/d', 'x'.repeat(65), '.hidden', 'a/.', 'a\\b', 'a\u0000b', ' lead', 'trail.', '~', 'a:b'])(
    'rejects folder %j',
    async (folder) => {
      const { filesDir, upload } = await setup();
      const res = await upload({ name: 'a.txt', folder }, 'data');
      expect(res.statusCode).toBe(400);
      expect(walk(filesDir)).toHaveLength(0);
    },
  );

  it('creates nested folders on demand and lists them', async () => {
    const { app, cookie, filesDir, upload } = await setup();
    const res = await upload({ name: 'a.txt', folder: 'Proyectos 2026/Docs (v1)' }, 'data');
    expect(res.statusCode).toBe(201);
    expect(existsSync(join(filesDir, 'Proyectos 2026', 'Docs (v1)'))).toBe(true);
    mkdirSync(join(filesDir, '.secret'));
    const list = await app.inject({ method: 'GET', url: '/api/files/folders', headers: { cookie } });
    expect((list.json() as { folders: string[] }).folders).toEqual(['Proyectos 2026', 'Proyectos 2026/Docs (v1)']);
  });

  it('defaults to a folder named after the text channel', async () => {
    const { app, filesDir, upload } = await setup();
    const row = app.db.prepare("SELECT id, name FROM channels WHERE type='text' LIMIT 1").get() as { id: number; name: string };
    const res = await upload({ name: 'a.txt', channelId: String(row.id) }, 'data');
    expect((res.json() as { folder: string }).folder).toBe(row.name.replace(/[^\p{L}\p{N}_-]+/gu, '-'));
    expect(readdirSync(filesDir)).toContain(row.name.replace(/[^\p{L}\p{N}_-]+/gu, '-'));
    const bad = await upload({ name: 'b.txt', channelId: '99999' }, 'data');
    expect((bad.json() as { folder: string }).folder).toBe('general');
  });

  it('refuses folders that are symlinks pointing outside the root', async () => {
    const { filesDir, outside, upload } = await setup();
    symlinkSync(outside, join(filesDir, 'escape'));
    const res = await upload({ name: 'pwn.txt', folder: 'escape' }, 'data');
    expect(res.statusCode).toBe(400);
    const nested = await upload({ name: 'pwn.txt', folder: 'escape/sub' }, 'data');
    expect(nested.statusCode).toBe(400);
    expect(readdirSync(outside)).toHaveLength(0);
  });

  it('enforces the size limit and leaves no partial file or row', async () => {
    const { app, filesDir, upload } = await setup({ maxFileBytes: 1024 });
    const ok = await upload({ name: 'ok.bin' }, Buffer.alloc(1024, 1));
    expect(ok.statusCode).toBe(201);
    const big = await upload({ name: 'big.bin' }, Buffer.alloc(1025, 1));
    expect(big.statusCode).toBe(413);
    // content-length lies/omitted: enforced while streaming
    const chunked = await app.inject({
      method: 'POST',
      url: '/api/files?name=chunked.bin',
      headers: {
        cookie: (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ana', password: 'contraseña-larga' } })).cookies.map((c) => `${c.name}=${c.value}`).join('; '),
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.alloc(5000, 1),
    });
    expect(chunked.statusCode).toBe(413);
    expect(walk(filesDir).filter((p) => /\.(part|bin)$/.test(p))).toHaveLength(1);
    expect((app.db.prepare('SELECT COUNT(*) AS n FROM chat_files').get() as { n: number }).n).toBe(1);
  });

  it('rejects empty bodies and unknown ids', async () => {
    const { app, cookie, upload } = await setup();
    expect((await upload({ name: 'empty.txt' }, Buffer.alloc(0))).statusCode).toBe(400);
    for (const id of ['nope', '../../etc/passwd', '00000000-0000-0000-0000-000000000000']) {
      const res = await app.inject({ method: 'GET', url: `/api/files/${encodeURIComponent(id)}`, headers: { cookie } });
      expect(res.statusCode).toBe(404);
    }
  });

  it('returns 404 when the file vanished from disk', async () => {
    const { app, cookie, filesDir, upload } = await setup();
    const { url } = (await upload({ name: 'gone.txt' }, 'data')).json() as { url: string };
    for (const p of walk(filesDir).filter((f) => f.endsWith('gone.txt'))) rmSync(p);
    expect((await app.inject({ method: 'GET', url, headers: { cookie } })).statusCode).toBe(404);
  });

  it('stores the real bytes', async () => {
    const { filesDir, upload } = await setup();
    const data = Buffer.from([0, 1, 2, 255, 254, 0]);
    await upload({ name: 'b.bin' }, data);
    const file = walk(filesDir).find((p) => p.endsWith('b.bin'))!;
    expect(readFileSync(file).equals(data)).toBe(true);
  });
});

describe('file upload config', () => {
  const base = {
    JWT_SECRET: 'test-secret-that-is-long-enough-123',
    SERVER_INVITE_CODE: 'x',
    LIVEKIT_API_KEY: 'k',
    LIVEKIT_API_SECRET: 's',
  };
  it('defaults to 2 GiB and accepts overrides', () => {
    expect(loadConfig(base).maxFileBytes).toBe(2 * 1024 ** 3);
    expect(loadConfig({ ...base, MAX_FILE_BYTES: '1048576', FILES_DIR: '/x' })).toMatchObject({ maxFileBytes: 1048576, filesDir: '/x' });
    expect(() => loadConfig({ ...base, MAX_FILE_BYTES: '-5' })).toThrow(/MAX_FILE_BYTES/);
  });
});

describe('Video streaming with Range', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-vid-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, ...overrides }));
    await app.ready();
    apps.push(app);
    const cookie = sessionCookie(await register(app, 'ana'));
    const upload = async (name: string, body: Buffer) =>
      (
        await app.inject({
          method: 'POST',
          url: `/api/files?${new URLSearchParams({ name }).toString()}`,
          headers: { cookie, 'content-type': 'application/octet-stream' },
          payload: body,
        })
      ).json() as { id: string };
    return { app, cookie, upload };
  }

  const data = Buffer.from('0123456789'.repeat(10)); // 100 bytes

  it('requires auth and only streams video types', async () => {
    const { app, cookie, upload } = await setup();
    const video = await upload('clip.mp4', data);
    const doc = await upload('doc.txt', data);
    expect((await app.inject({ method: 'GET', url: `/api/files/${video.id}/stream` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/files/${doc.id}/stream`, headers: { cookie } })).statusCode).toBe(404);
    const meta = (await app.inject({ method: 'GET', url: `/api/files/${video.id}/meta`, headers: { cookie } })).json();
    expect(meta).toMatchObject({ kind: 'video', mimeType: 'video/mp4' });
    const docMeta = (await app.inject({ method: 'GET', url: `/api/files/${doc.id}/meta`, headers: { cookie } })).json();
    expect(docMeta.kind).toBeUndefined();
  });

  /** Fake ffprobe that prints `json` and counts its calls. */
  function fakeFfprobe(json: string, exitCode = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'd2-probe-'));
    dirs.push(dir);
    const calls = join(dir, 'calls');
    const bin = join(dir, 'ffprobe');
    writeFileSync(bin, `#!/bin/bash\necho x >> "${calls}"\necho '${json}'\nexit ${exitCode}\n`);
    chmodSync(bin, 0o755);
    return { bin, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0) };
  }

  it('gives the video size in /meta, probed once and kept (also for old uploads)', async () => {
    const probe = fakeFfprobe('{"streams":[{"width":1920,"height":1080,"side_data_list":[{"rotation":-90}]}]}');
    const { app, cookie, upload } = await setup({ ffprobePath: probe.bin });
    const video = await upload('vertical.mp4', data);
    const doc = await upload('doc.txt', data);
    const meta = () => app.inject({ method: 'GET', url: `/api/files/${video.id}/meta`, headers: { cookie } }).then((r) => r.json());
    const [a, b] = await Promise.all([meta(), meta()]);
    expect(a).toMatchObject({ kind: 'video', width: 1080, height: 1920 });
    expect(b).toMatchObject({ width: 1080, height: 1920 });
    expect(await meta()).toMatchObject({ width: 1080, height: 1920 });
    expect(probe.calls()).toBe(1);
    const docMeta = (await app.inject({ method: 'GET', url: `/api/files/${doc.id}/meta`, headers: { cookie } })).json();
    expect(docMeta.width).toBeUndefined();
    expect(probe.calls()).toBe(1);
  }, 30_000);

  it('leaves the size out when ffprobe cannot read the video, without retrying each time', async () => {
    const probe = fakeFfprobe('', 1);
    const { app, cookie, upload } = await setup({ ffprobePath: probe.bin });
    const video = await upload('roto.mp4', data);
    for (let i = 0; i < 2; i++) {
      const meta = (await app.inject({ method: 'GET', url: `/api/files/${video.id}/meta`, headers: { cookie } })).json();
      expect(meta).toMatchObject({ kind: 'video' });
      expect(meta.width).toBeUndefined();
    }
    expect(probe.calls()).toBe(1);
  }, 30_000);

  it('reads display size from the probe: pixel aspect, rotation and junk', () => {
    expect(videoSizeFromProbe({ width: 640, height: 360 })).toEqual({ width: 640, height: 360 });
    expect(videoSizeFromProbe({ width: 720, height: 576, sample_aspect_ratio: '16:11' })).toEqual({ width: 1047, height: 576 });
    expect(videoSizeFromProbe({ width: 1280, height: 720, tags: { rotate: '90' } })).toEqual({ width: 720, height: 1280 });
    expect(videoSizeFromProbe({ width: 0, height: 720 })).toBeNull();
    expect(videoSizeFromProbe(undefined)).toBeNull();
  });

  it('serves the full body with safe headers', async () => {
    const { app, cookie, upload } = await setup();
    const { id } = await upload('clip.webm', data);
    const res = await app.inject({ method: 'GET', url: `/api/files/${id}/stream`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('video/webm');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.rawPayload.equals(data)).toBe(true);
  });

  it.each([
    ['bytes=0-9', 0, 9],
    ['bytes=90-', 90, 99],
    ['bytes=-5', 95, 99],
    ['bytes=50-5000', 50, 99],
  ])('answers Range %s with 206', async (range, start, end) => {
    const { app, cookie, upload } = await setup();
    const { id } = await upload('clip.mp4', data);
    const res = await app.inject({ method: 'GET', url: `/api/files/${id}/stream`, headers: { cookie, range } });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe(`bytes ${start}-${end}/100`);
    expect(res.rawPayload.equals(data.subarray(start, end + 1))).toBe(true);
  });

  it.each(['bytes=200-300', 'bytes=abc', 'bytes=-', 'bytes=5-2'])('rejects Range %s with 416', async (range) => {
    const { app, cookie, upload } = await setup();
    const { id } = await upload('clip.mp4', data);
    const res = await app.inject({ method: 'GET', url: `/api/files/${id}/stream`, headers: { cookie, range } });
    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */100');
  });
});

describe('isInside', () => {
  it('accepts the root and its children, with POSIX and Windows separators', () => {
    expect(isInside('/data/files', '/data/files', '/')).toBe(true);
    expect(isInside('/data/files', '/data/files/a/b.png', '/')).toBe(true);
    expect(isInside('/data/files/', '/data/files/a.png', '/')).toBe(true);
    expect(isInside('/data/files', '/data/files-other/a.png', '/')).toBe(false);
    expect(isInside('/data/files', '/data/a.png', '/')).toBe(false);

    expect(isInside('C:\\data\\files', 'C:\\data\\files\\.whiteboard\\x.png', '\\')).toBe(true);
    expect(isInside('C:\\data\\files', 'C:\\data\\files-other\\x.png', '\\')).toBe(false);
    // The old `root + '/'` check refused every file on Windows:
    expect('C:\\data\\files\\x.png'.startsWith('C:\\data\\files' + '/')).toBe(false);
  });
});
