import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { register, registerAndGetCookie, sessionCookie, testConfig } from './helpers.js';
import { buildZip, fakePng, fakeWebp } from './stickerFixtures.js';

const audio = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe('Sticker packs', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-stickers-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, ...overrides }));
    await app.ready();
    apps.push(app);
    const ana = sessionCookie(await register(app, 'ana')); // first user = admin
    const bea = await registerAndGetCookie(app, 'bea');
    const cai = await registerAndGetCookie(app, 'cai');
    const importPack = (cookie: string, zip: Buffer | string, name = 'pack.wastickers') =>
      app.inject({
        method: 'POST',
        url: `/api/stickers/packs?name=${encodeURIComponent(name)}`,
        headers: { cookie, 'content-type': 'application/octet-stream' },
        payload: zip,
      });
    const good = () =>
      buildZip([
        { name: 'title.txt', data: 'Gatitos\n' },
        { name: 'author.txt', data: 'Ana' },
        { name: 'tray.png', data: fakePng() },
        { name: '2.webp', data: fakeWebp({ animated: true }) },
        { name: '10.webp', data: fakeWebp() },
        { name: '1.webp', data: fakeWebp() },
      ]);
    return { app, filesDir, ana, bea, cai, importPack, good };
  }

  it('requires authentication', async () => {
    const { app } = await setup();
    for (const [method, url] of [
      ['POST', '/api/stickers/packs'],
      ['GET', '/api/stickers'],
      ['GET', '/api/stickers/aaaaaaaa-bbbb/image'],
      ['DELETE', '/api/stickers/packs/aaaaaaaa-bbbb'],
    ] as const) {
      expect((await app.inject({ method, url, payload: method === 'POST' ? 'x' : undefined })).statusCode).toBe(401);
    }
  });

  it('imports a valid pack, ordering stickers naturally and ignoring the tray icon', async () => {
    const { app, bea, good, importPack, filesDir } = await setup();
    const res = await importPack(bea, good());
    expect(res.statusCode).toBe(201);
    const { pack } = res.json();
    expect(pack).toMatchObject({ name: 'Gatitos', author: 'Ana', username: 'bea' });
    expect(pack.stickers).toHaveLength(3);
    expect(pack.stickers.map((s: { animated: boolean }) => s.animated)).toEqual([false, true, false]);

    const list = (await app.inject({ method: 'GET', url: '/api/stickers', headers: { cookie: bea } })).json();
    expect(list.packs).toHaveLength(1);

    const img = await app.inject({ method: 'GET', url: `/api/stickers/${pack.stickers[0].id}/image`, headers: { cookie: bea } });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect(img.rawPayload.equals(fakeWebp())).toBe(true);

    const files = readdirSync(join(filesDir, 'stickers'), { recursive: true });
    expect(files.filter((f) => String(f).endsWith('.webp'))).toHaveLength(3);
  });

  it('falls back to the file name when there is no title and accepts loose png/webp zips', async () => {
    const { ana, importPack } = await setup();
    const zip = buildZip([
      { name: 'a.png', data: fakePng(), store: true },
      { name: 'carpeta/b.webp', data: fakeWebp() },
    ]);
    const res = await importPack(ana, zip, 'Mi paquete.zip');
    expect(res.statusCode).toBe(201);
    expect(res.json().pack.name).toBe('Mi paquete');
    expect(res.json().pack.stickers).toHaveLength(2);
  });

  it('rejects non-zip bodies, empty zips and zips without stickers', async () => {
    const { ana, importPack } = await setup();
    expect((await importPack(ana, 'esto no es un zip')).statusCode).toBe(400);
    expect((await importPack(ana, buildZip([]))).statusCode).toBe(400);
    expect((await importPack(ana, buildZip([{ name: 'title.txt', data: 'x' }]))).statusCode).toBe(400);
  });

  it('validates image type by bytes, not by extension', async () => {
    const { ana, importPack } = await setup();
    const html = buildZip([{ name: 'x.webp', data: '<script>alert(1)</script>' }]);
    const res = await importPack(ana, html);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('not a valid');
    const svg = buildZip([{ name: 'x.svg', data: '<svg onload=alert(1)/>' }, { name: 'ok.webp', data: fakeWebp() }]);
    const ok = await importPack(ana, svg);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().pack.stickers).toHaveLength(1); // svg ignored, never stored
  });

  it.each(['../../evil.webp', '/etc/evil.webp', 'a/../../b.webp', 'c:/x.webp', 'a\\b.webp'])(
    'rejects an archive with the unsafe entry name %s and writes nothing',
    async (name) => {
      const { ana, importPack, filesDir } = await setup();
      const res = await importPack(ana, buildZip([{ name, data: fakeWebp() }, { name: 'ok.webp', data: fakeWebp() }]));
      expect(res.statusCode).toBe(400);
      expect(existsSync(join(filesDir, 'stickers')) ? readdirSync(join(filesDir, 'stickers')) : []).toEqual([]);
    },
  );

  it('never uses stored names for disk paths', async () => {
    const { ana, importPack, filesDir } = await setup();
    const res = await importPack(ana, buildZip([{ name: 'weird name;$(x).webp', data: fakeWebp() }]), '../../../x.zip');
    expect(res.statusCode).toBe(201);
    const names = readdirSync(join(filesDir, 'stickers'), { recursive: true }).map(String);
    expect(names.every((n) => /^[\p{L}\p{N}_/.-]+$/u.test(n))).toBe(true);
    expect(existsSync(join(filesDir, '..', 'x'))).toBe(false);
  });

  it('enforces limits: zip size, sticker count, image size', async () => {
    const { ana, importPack } = await setup({ stickerMaxZipBytes: 2048, stickerMaxCount: 2, stickerMaxImageBytes: 1500 });
    expect((await importPack(ana, Buffer.alloc(4096, 1))).statusCode).toBe(413);

    const three = buildZip([1, 2, 3].map((n) => ({ name: `${n}.webp`, data: fakeWebp() })));
    const tooMany = await importPack(ana, three);
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json().error).toContain('at most 2');

    const big = buildZip([{ name: 'big.webp', data: fakeWebp({ size: 2000 }) }]);
    const tooBig = await importPack(ana, big);
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().error).toContain('too large');
  });

  it('survives zip bombs and archives with lying headers', async () => {
    const { ana, importPack } = await setup();
    // Declares 100 bytes but inflates to 5 MB.
    const bomb = buildZip([{ name: 'a.webp', data: Buffer.alloc(5 * 1024 * 1024), declaredSize: 100 }]);
    expect((await importPack(ana, bomb)).statusCode).toBe(400);
    // Declares a huge size.
    const huge = buildZip([{ name: 'a.webp', data: fakeWebp(), declaredSize: 900_000_000 }]);
    expect((await importPack(ana, huge)).statusCode).toBe(400);
    // Truncated archive.
    const cut = buildZip([{ name: 'a.webp', data: fakeWebp() }]);
    expect((await importPack(ana, cut.subarray(0, cut.length - 10))).statusCode).toBe(400);
  });

  it('loads the limits from the environment', () => {
    const cfg = loadConfig({
      JWT_SECRET: 'x'.repeat(20), SERVER_INVITE_CODE: 'a', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's',
      STICKER_MAX_COUNT: '10', STICKER_MAX_ZIP_BYTES: '4096',
    });
    expect(cfg.stickerMaxCount).toBe(10);
    expect(cfg.stickerMaxZipBytes).toBe(4096);
    expect(cfg.stickerMaxImageBytes).toBe(500 * 1024);
  });

  it('only the importer or an admin can delete a pack', async () => {
    const { app, ana, bea, cai, good, importPack, filesDir } = await setup();
    const { pack } = (await importPack(bea, good())).json();
    const del = (cookie: string) =>
      app.inject({ method: 'DELETE', url: `/api/stickers/packs/${pack.id}`, headers: { cookie } });
    expect((await del(cai)).statusCode).toBe(403);
    expect((await del(bea)).statusCode).toBe(200);
    expect((await del(bea)).statusCode).toBe(404);
    expect(readdirSync(join(filesDir, 'stickers'))).toEqual([]);

    const second = (await importPack(bea, good())).json().pack;
    expect((await app.inject({ method: 'DELETE', url: `/api/stickers/packs/${second.id}`, headers: { cookie: ana } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/stickers/${second.stickers[0].id}/image`, headers: { cookie: ana } })).statusCode).toBe(404);
  });

  it('keeps favorites per user, idempotent, capped, and drops them with the sticker', async () => {
    const { app, ana, bea, good, importPack } = await setup();
    const pack = (await importPack(ana, good())).json().pack;
    const [a, b] = [pack.stickers[0].id, pack.stickers[1].id];
    const req = (method: 'GET' | 'PUT' | 'DELETE', url: string, cookie?: string) =>
      app.inject({ method, url, headers: cookie ? { cookie } : {} });
    expect((await req('GET', '/api/stickers/favorites')).statusCode).toBe(401);
    expect((await req('PUT', `/api/stickers/${a}/favorite`)).statusCode).toBe(401);
    expect((await req('PUT', '/api/stickers/aaaaaaaa-bbbb/favorite', ana)).statusCode).toBe(404);

    expect((await req('PUT', `/api/stickers/${a}/favorite`, ana)).statusCode).toBe(204);
    expect((await req('PUT', `/api/stickers/${a}/favorite`, ana)).statusCode).toBe(204);
    expect((await req('PUT', `/api/stickers/${b}/favorite`, ana)).statusCode).toBe(204);
    expect((await req('GET', '/api/stickers/favorites', ana)).json().ids).toEqual([a, b]);
    expect((await req('GET', '/api/stickers/favorites', bea)).json().ids).toEqual([]);

    expect((await req('DELETE', `/api/stickers/${a}/favorite`, ana)).statusCode).toBe(204);
    expect((await req('DELETE', `/api/stickers/${a}/favorite`, bea)).statusCode).toBe(204);
    expect((await req('GET', '/api/stickers/favorites', ana)).json().ids).toEqual([b]);

    await req('DELETE', `/api/stickers/packs/${pack.id}`, ana);
    expect((await req('GET', '/api/stickers/favorites', ana)).json().ids).toEqual([]);
  });

  describe('disk coherence', () => {
    const list = async (app: FastifyInstance, cookie: string) =>
      (await app.inject({ method: 'GET', url: '/api/stickers', headers: { cookie } })).json().packs as Array<{
        id: string;
        stickers: Array<{ id: string; hasSound: boolean }>;
      }>;
    const favs = async (app: FastifyInstance, cookie: string) =>
      (await app.inject({ method: 'GET', url: '/api/stickers/favorites', headers: { cookie } })).json().ids as string[];
    const fav = (app: FastifyInstance, cookie: string, id: string) =>
      app.inject({ method: 'PUT', url: `/api/stickers/${id}/favorite`, headers: { cookie } });
    const packDir = (filesDir: string) => join(filesDir, 'stickers', readdirSync(join(filesDir, 'stickers'))[0]!);
    /** Jumps past the short reconcile cache without really waiting. */
    const pastCache = () => vi.setSystemTime(Date.now() + 6000);
    beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
    afterEach(() => vi.useRealTimers());

    it('drops stickers deleted from disk with their favorites, and the pack once empty', async () => {
      const { app, ana, good, importPack, filesDir } = await setup();
      const pack = (await importPack(ana, good())).json().pack;
      for (const s of pack.stickers) await fav(app, ana, s.id);
      const dir = packDir(filesDir);
      const files = readdirSync(dir);
      expect(files).toHaveLength(3);

      rmSync(join(dir, files[0]!));
      pastCache();
      const afterOne = await list(app, ana);
      expect(afterOne[0]!.stickers).toHaveLength(2);
      expect((await favs(app, ana)).sort()).toEqual(afterOne[0]!.stickers.map((s) => s.id).sort());

      for (const f of files.slice(1)) rmSync(join(dir, f));
      pastCache();
      expect(await list(app, ana)).toEqual([]);
      expect(await favs(app, ana)).toEqual([]);
    });

    it('serves 404 for a missing image and forgets it immediately; clears missing sounds', async () => {
      const { app, ana, importPack, filesDir } = await setup();
      const zip = buildZip([
        { name: 'title.txt', data: 'Sonoro' },
        { name: 'hola.webp', data: fakeWebp() },
        { name: 'adios.webp', data: fakeWebp() },
        { name: 'hola.mp3', data: audio('a.mp3') },
      ]);
      const pack = (await importPack(ana, zip)).json().pack;
      const withSound = pack.stickers.find((s: { hasSound: boolean }) => s.hasSound);
      const other = pack.stickers.find((s: { hasSound: boolean }) => !s.hasSound);
      const dir = packDir(filesDir);
      rmSync(join(dir, readdirSync(dir).find((f) => f.includes('.sound.'))!));
      const get = (path: string) => app.inject({ method: 'GET', url: path, headers: { cookie: ana } });
      expect((await get(`/api/stickers/${withSound.id}/sound`)).statusCode).toBe(404);
      expect((await list(app, ana))[0]!.stickers.find((s) => s.id === withSound.id)!.hasSound).toBe(false);

      for (const f of readdirSync(dir)) if (f.startsWith(other.id)) rmSync(join(dir, f));
      expect((await get(`/api/stickers/${other.id}/image`)).statusCode).toBe(404);
      expect((await list(app, ana))[0]!.stickers.map((s) => s.id)).not.toContain(other.id);
    });

    it('touches nothing when the stickers folder is unavailable (e.g. unmounted volume)', async () => {
      const { app, ana, good, importPack, filesDir } = await setup();
      await importPack(ana, good());
      renameSync(join(filesDir, 'stickers'), join(filesDir, 'stickers-away'));
      pastCache();
      expect(await list(app, ana)).toHaveLength(1);
      renameSync(join(filesDir, 'stickers-away'), join(filesDir, 'stickers'));
      pastCache();
      expect((await list(app, ana))[0]!.stickers).toHaveLength(3);
    });

    it('stays fast with thousands of stickers', async () => {
      const { app, ana, good, importPack } = await setup();
      const first = (await importPack(ana, good())).json().pack;
      const db = (app as unknown as { db: import('../src/db.js').DB }).db;
      const insP = db.prepare("INSERT INTO sticker_packs (id, name, dir, created_at) VALUES (?, 'bulk', ?, 1)");
      const insS = db.prepare(
        "INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size) VALUES (?, ?, ?, ?, 'image/webp', 1)",
      );
      db.transaction(() => {
        for (let p = 0; p < 20; p++) {
          insP.run(`bulk-pack-${p}`, `bulk-${p}`);
          for (let i = 0; i < 100; i++) insS.run(`bulk-${p}-${i}-aaaa`, `bulk-pack-${p}`, i, `${i}.webp`);
        }
      })();
      pastCache();
      const t0 = performance.now();
      const packs = await list(app, ana); // all bulk files are missing: ~2000 rows reconciled in one pass
      const ms = performance.now() - t0;
      expect(packs.map((p) => p.id)).toEqual([first.id]);
      expect(ms).toBeLessThan(1000);
    });
  });

  it('answers 404 for malformed sticker ids', async () => {
    const { app, ana } = await setup();
    for (const id of ['..', '%2e%2e', 'zzzzzzzz', 'a'.repeat(100)]) {
      expect((await app.inject({ method: 'GET', url: `/api/stickers/${id}/image`, headers: { cookie: ana } })).statusCode).toBe(404);
    }
  });

  describe('sounds', () => {
    const soundZip = (extra: Array<{ name: string; data: Buffer | string }> = []) =>
      buildZip([
        { name: 'title.txt', data: 'Con sonido' },
        { name: 'hola.webp', data: fakeWebp() },
        { name: 'adios.webp', data: fakeWebp() },
        { name: 'hola.mp3', data: audio('a.mp3') },
        { name: 'suelto.ogg', data: audio('a.ogg') }, // no sticker with that name: ignored
        ...extra,
      ]);

    it('pairs sounds with stickers by base name when importing', async () => {
      const { app, bea, importPack } = await setup();
      const res = await importPack(bea, soundZip());
      expect(res.statusCode).toBe(201);
      const stickers = res.json().pack.stickers as Array<{ id: string; hasSound: boolean; soundMs: number }>;
      expect(stickers.map((s) => s.hasSound)).toEqual([false, true]); // adios, hola (natural order)
      expect(stickers[1]!.soundMs).toBeGreaterThan(1900);
      const snd = await app.inject({ method: 'GET', url: `/api/stickers/${stickers[1]!.id}/sound`, headers: { cookie: bea } });
      expect(snd.statusCode).toBe(200);
      expect(snd.headers['content-type']).toBe('audio/mpeg');
      expect(snd.headers['x-content-type-options']).toBe('nosniff');
      expect(snd.rawPayload.equals(audio('a.mp3'))).toBe(true);
      expect((await app.inject({ method: 'GET', url: `/api/stickers/${stickers[0]!.id}/sound`, headers: { cookie: bea } })).statusCode).toBe(404);
    });

    it('tells whether one sticker has a sound, without serving it', async () => {
      const { app, bea, cai, importPack } = await setup();
      const stickers = (await importPack(bea, soundZip())).json().pack.stickers as Array<{ id: string }>;
      const info = (id: string, cookie?: string) =>
        app.inject({ method: 'GET', url: `/api/stickers/${id}`, headers: cookie ? { cookie } : {} });

      const withSound = await info(stickers[1]!.id, cai); // any signed-in user, not only the importer
      expect(withSound.statusCode).toBe(200);
      expect(withSound.json().sticker).toMatchObject({ id: stickers[1]!.id, hasSound: true, animated: false });
      expect(withSound.json().sticker.soundMs).toBeGreaterThan(1900);
      expect((await info(stickers[0]!.id, cai)).json().sticker).toMatchObject({ hasSound: false, soundMs: null });

      expect((await info(stickers[1]!.id)).statusCode).toBe(401);
      expect((await info('aaaaaaaa-0000', cai)).statusCode).toBe(404);
      expect((await info('zzzz', cai)).statusCode).toBe(404);
      // The fixed sub-routes still win over the parameter.
      expect((await app.inject({ method: 'GET', url: '/api/stickers/favorites', headers: { cookie: cai } })).json()).toHaveProperty('ids');
    });

    it.each([
      ['disguised html', 'x.mp3', () => Buffer.from('<script>alert(1)</script>'), 'not a valid'],
      ['too long', 'x.mp3', () => audio('long.mp3'), 'longer than 10 s'],
    ])('rejects a %s sound in the zip', async (_label, name, data, msg) => {
      const { ana, importPack } = await setup();
      const res = await importPack(ana, soundZip([{ name, data: data() }]));
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain(msg);
    });

    it('rejects an oversized sound in the zip', async () => {
      const { ana, importPack } = await setup({ stickerMaxSoundBytes: 4096 });
      const res = await importPack(ana, soundZip());
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('too large');
    });

    it('assigns, replaces and removes a sound by hand, with permissions', async () => {
      const { app, ana, bea, cai, good, importPack, filesDir } = await setup();
      const pack = (await importPack(bea, good())).json().pack;
      const id = pack.stickers[0].id as string;
      const put = (cookie: string, body: Buffer) =>
        app.inject({ method: 'PUT', url: `/api/stickers/${id}/sound`, headers: { cookie, 'content-type': 'application/octet-stream' }, payload: body });
      const soundFiles = () => readdirSync(join(filesDir, 'stickers'), { recursive: true }).map(String).filter((f) => f.includes('.sound.'));

      expect((await put(cai, audio('a.mp3'))).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url: `/api/stickers/${id}/sound`, payload: audio('a.mp3') })).statusCode).toBe(401);
      expect((await put(bea, audio('a.mp3'))).statusCode).toBe(200);
      expect(soundFiles()).toHaveLength(1);

      // Replace with another format: the old file disappears.
      expect((await put(ana, audio('a.opus'))).statusCode).toBe(200); // admin
      expect(soundFiles()).toHaveLength(1);
      expect(soundFiles()[0]).toMatch(/\.sound\.ogg$/);
      const list = (await app.inject({ method: 'GET', url: '/api/stickers', headers: { cookie: bea } })).json();
      expect(list.packs[0].stickers[0]).toMatchObject({ hasSound: true });

      // Invalid / too long / too big are refused and keep the previous sound.
      expect((await put(bea, Buffer.from('nope'))).statusCode).toBe(400);
      expect((await put(bea, audio('long.mp3'))).statusCode).toBe(400);
      expect((await put(bea, Buffer.alloc(config300k(), 1))).statusCode).toBe(413);
      expect(soundFiles()).toHaveLength(1);

      expect((await app.inject({ method: 'DELETE', url: `/api/stickers/${id}/sound`, headers: { cookie: cai } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: `/api/stickers/${id}/sound`, headers: { cookie: bea } })).statusCode).toBe(200);
      expect(soundFiles()).toHaveLength(0);
      expect((await app.inject({ method: 'GET', url: `/api/stickers/${id}/sound`, headers: { cookie: bea } })).statusCode).toBe(404);
    });
  });
});

const config300k = () => 300 * 1024 + 1;
