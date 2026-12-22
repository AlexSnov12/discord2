import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { buildApp } from '../src/index.js';
import { registerStickerRoutes } from '../src/routes/stickers.js';
import { webpSize } from '../src/stickerMedia.js';
import { register, registerAndGetCookie, sessionCookie, testConfig } from './helpers.js';
import { fakePng, fakeWebp, sizedWebp } from './stickerFixtures.js';

const audio = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe('Personal stickers', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-personal-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, stickerPersonalCooldownMs: 0, ...overrides }));
    await app.ready();
    apps.push(app);
    const ana = sessionCookie(await register(app, 'ana')); // admin
    const bea = await registerAndGetCookie(app, 'bea');
    const cai = await registerAndGetCookie(app, 'cai');
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie?: string, payload?: Buffer | object) =>
      app.inject({
        method,
        url,
        headers: { ...(cookie ? { cookie } : {}), ...(Buffer.isBuffer(payload) ? { 'content-type': 'application/octet-stream' } : {}) },
        payload: payload as never,
      });
    const create = (cookie: string, img: Buffer = sizedWebp(512, 512), name = 'Mi sticker') =>
      call('POST', `/api/stickers/personal?name=${encodeURIComponent(name)}`, cookie, img);
    const mine = async (cookie: string) => (await call('GET', '/api/stickers', cookie)).json();
    return { app, filesDir, ana, bea, cai, call, create, mine };
  }

  it('reads WebP sizes from VP8X, VP8L and VP8 headers', () => {
    expect(webpSize(sizedWebp(512, 300))).toEqual({ width: 512, height: 300 });
    expect(webpSize(sizedWebp(200, 513, 'VP8L'))).toEqual({ width: 200, height: 513 });
    expect(webpSize(sizedWebp(100, 90, 'VP8 '))).toEqual({ width: 100, height: 90 });
    expect(webpSize(Buffer.from('nope'))).toBeNull();
  });

  it('requires authentication', async () => {
    const { call } = await setup();
    expect((await call('POST', '/api/stickers/personal', undefined, sizedWebp(8, 8))).statusCode).toBe(401);
    expect((await call('PATCH', '/api/stickers/aaaaaaaa-bbbb', undefined, { name: 'x' })).statusCode).toBe(401);
    expect((await call('DELETE', '/api/stickers/aaaaaaaa-bbbb')).statusCode).toBe(401);
  });

  it('creates a personal sticker visible only in its owner\'s "mine" list, not in public packs', async () => {
    const { bea, cai, create, mine, call, filesDir } = await setup();
    const res = await create(bea, sizedWebp(512, 512), '  Hola\nmundo  ');
    expect(res.statusCode).toBe(201);
    const { sticker } = res.json();
    expect(sticker.name).toBe('Hola'); // first line only, trimmed
    expect((await mine(bea)).personal.map((s: { id: string }) => s.id)).toEqual([sticker.id]);
    expect((await mine(bea)).packs).toEqual([]);
    expect((await mine(cai)).personal).toEqual([]);
    expect((await mine(cai)).packs).toEqual([]);
    // anyone logged in can fetch the image (it is shown in chat)
    const img = await call('GET', `/api/stickers/${sticker.id}/image`, cai);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    const folder = readdirSync(join(filesDir, 'stickers', 'personales'));
    expect(folder).toHaveLength(1);
    expect(folder[0]).toMatch(/^bea-\d+$/);
  });

  it('rejects malicious or invalid images', async () => {
    const { bea, create, mine } = await setup();
    const bad: Array<[string, Buffer]> = [
      ['png', fakePng()],
      ['text', Buffer.from('<script>alert(1)</script>')],
      ['truncated webp', sizedWebp(10, 10).subarray(0, 20)],
      ['too big', sizedWebp(513, 512)],
      ['huge dims', sizedWebp(16000, 16000)],
    ];
    for (const [label, buf] of bad) expect((await create(bea, buf)).statusCode, label).toBe(400);
    expect((await create(bea, Buffer.alloc(0))).statusCode).toBe(415);
    expect((await create(bea, Buffer.alloc(600 * 1024, 1))).statusCode).toBe(413);
    expect((await mine(bea)).personal).toEqual([]);
  });

  it('keeps animated WebP stickers (WhatsApp) as uploaded and flags them animated', async () => {
    const { bea, create, mine, call } = await setup();
    const anim = fakeWebp({ animated: true, size: 64 });
    const res = await create(bea, anim, 'Baile');
    expect(res.statusCode).toBe(201);
    expect(res.json().sticker.animated).toBe(true);
    expect((await mine(bea)).personal[0].animated).toBe(true);
    const img = await call('GET', `/api/stickers/${res.json().sticker.id}/image`, bea);
    expect(Buffer.compare(img.rawPayload, anim)).toBe(0);
  });

  it('cannot escape the folder through the user name or sticker name', async () => {
    const { bea, create, filesDir } = await setup();
    expect((await create(bea, sizedWebp(8, 8), '../../etc/passwd')).statusCode).toBe(201);
    const root = join(filesDir, 'stickers');
    expect(readdirSync(root)).toEqual(['personales']);
    expect(existsSync(join(filesDir, 'etc'))).toBe(false);
  });

  it('enforces the per-user limit and the creation cooldown', async () => {
    const { bea, cai, create } = await setup({ stickerPersonalMax: 2 });
    expect((await create(bea)).statusCode).toBe(201);
    expect((await create(bea)).statusCode).toBe(201);
    expect((await create(bea)).statusCode).toBe(409);
    expect((await create(cai)).statusCode).toBe(201); // limit is per user

    const cd = await setup({ stickerPersonalCooldownMs: 60_000 });
    expect((await cd.create(cd.bea)).statusCode).toBe(201);
    const second = await cd.create(cd.bea);
    expect(second.statusCode).toBe(429);
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
    expect((await cd.create(cd.cai)).statusCode).toBe(201); // cooldown is per user
  });

  it('only the owner or an admin can rename, set sound and delete', async () => {
    const { ana, bea, cai, create, call, mine } = await setup();
    const { sticker } = (await create(bea)).json();
    expect((await call('PATCH', `/api/stickers/${sticker.id}`, cai, { name: 'robado' })).statusCode).toBe(403);
    expect((await call('PUT', `/api/stickers/${sticker.id}/sound`, cai, audio('a.mp3'))).statusCode).toBe(403);
    expect((await call('DELETE', `/api/stickers/${sticker.id}`, cai)).statusCode).toBe(403);

    expect((await call('PATCH', `/api/stickers/${sticker.id}`, bea, { name: 'Nuevo' })).statusCode).toBe(200);
    expect((await call('PATCH', `/api/stickers/${sticker.id}`, bea, { name: '   ' })).statusCode).toBe(400);
    expect((await call('PUT', `/api/stickers/${sticker.id}/sound`, bea, audio('a.mp3'))).statusCode).toBe(200);
    expect((await call('PUT', `/api/stickers/${sticker.id}/sound`, bea, Buffer.from('not audio at all'))).statusCode).toBe(400);
    const list = (await mine(bea)).personal[0];
    expect(list).toMatchObject({ name: 'Nuevo', hasSound: true });
    expect((await call('GET', `/api/stickers/${sticker.id}/sound`, cai)).statusCode).toBe(200);

    expect((await call('PATCH', `/api/stickers/${sticker.id}`, ana, { name: 'Admin' })).statusCode).toBe(200);
    expect((await call('DELETE', `/api/stickers/${sticker.id}`, ana)).statusCode).toBe(200);
    expect((await call('GET', `/api/stickers/${sticker.id}/image`, bea)).statusCode).toBe(404);
  });

  it('non-personal stickers cannot be renamed or deleted through these routes', async () => {
    const { ana, call, app } = await setup();
    const db = (app as unknown as { db: import('../src/db.js').DB }).db;
    db.prepare("INSERT INTO sticker_packs (id, name, dir, created_at) VALUES ('pp', 'Pub', 'pub', 1)").run();
    db.prepare("INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size) VALUES ('aaaaaaaa-0001', 'pp', 0, 'a.webp', 'image/webp', 1)").run();
    expect((await call('PATCH', '/api/stickers/aaaaaaaa-0001', ana, { name: 'x' })).statusCode).toBe(404);
    expect((await call('DELETE', '/api/stickers/aaaaaaaa-0001', ana)).statusCode).toBe(404);
  });

  it('shares favorites across users: others star it and keep it after its author deletes it', async () => {
    const { bea, cai, create, call, filesDir } = await setup();
    const { sticker } = (await create(bea, sizedWebp(512, 512), 'Compartido')).json();
    expect((await call('PUT', `/api/stickers/${sticker.id}/sound`, bea, audio('a.mp3'))).statusCode).toBe(200);
    expect((await call('PUT', `/api/stickers/${sticker.id}/favorite`, cai)).statusCode).toBe(204);
    expect((await call('PUT', `/api/stickers/${sticker.id}/favorite`, bea)).statusCode).toBe(204);
    const favs = (await call('GET', '/api/stickers/favorites', cai)).json();
    expect(favs.ids).toEqual([sticker.id]);
    expect(favs.stickers[0]).toMatchObject({ id: sticker.id, name: 'Compartido', packName: 'Personal' });
    // cai still does not see it in "mine"
    expect((await call('GET', '/api/stickers', cai)).json().personal).toEqual([]);

    const del = await call('DELETE', `/api/stickers/${sticker.id}`, bea);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ ok: true, kept: true });
    // gone for its author (mine, own favorite, gallery) and no longer manageable
    expect((await call('GET', '/api/stickers', bea)).json().personal).toEqual([]);
    expect((await call('GET', '/api/stickers/favorites', bea)).json().ids).toEqual([]);
    expect((await call('GET', '/api/stickers/gallery', cai)).json().authors).toEqual([]);
    expect((await call('PATCH', `/api/stickers/${sticker.id}`, bea, { name: 'x' })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/stickers/${sticker.id}`, bea)).statusCode).toBe(404);
    expect((await call('DELETE', `/api/stickers/${sticker.id}/sound`, bea)).statusCode).toBe(404);
    // nobody new can star it
    expect((await call('PUT', `/api/stickers/${sticker.id}/favorite`, bea)).statusCode).toBe(404);
    // cai keeps it: listed, image and sound still served
    expect((await call('GET', '/api/stickers/favorites', cai)).json().ids).toEqual([sticker.id]);
    expect((await call('GET', `/api/stickers/${sticker.id}/image`, cai)).statusCode).toBe(200);
    expect((await call('GET', `/api/stickers/${sticker.id}/sound`, cai)).statusCode).toBe(200);
    expect((await call('GET', `/api/stickers/${sticker.id}`, cai)).json().sticker).toMatchObject({ hasSound: true });

    // unstarring it as the last one purges the row and the files
    const dir = join(filesDir, 'stickers', 'personales', readdirSync(join(filesDir, 'stickers', 'personales'))[0]!);
    expect(readdirSync(dir)).toHaveLength(2);
    expect((await call('DELETE', `/api/stickers/${sticker.id}/favorite`, cai)).statusCode).toBe(204);
    expect((await call('GET', '/api/stickers/favorites', cai)).json().ids).toEqual([]);
    expect((await call('GET', `/api/stickers/${sticker.id}/image`, cai)).statusCode).toBe(404);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('deleting a sticker nobody kept removes it at once, and a deleted one frees a slot', async () => {
    const { bea, create, call, filesDir } = await setup({ stickerPersonalMax: 1 });
    const { sticker } = (await create(bea)).json();
    expect((await create(bea)).statusCode).toBe(409);
    expect((await call('DELETE', `/api/stickers/${sticker.id}`, bea)).json()).toEqual({ ok: true, kept: false });
    const dir = join(filesDir, 'stickers', 'personales', readdirSync(join(filesDir, 'stickers', 'personales'))[0]!);
    expect(readdirSync(dir)).toEqual([]);
    expect((await create(bea)).statusCode).toBe(201);
  });

  it('purges at startup deleted stickers whose favorites went away (e.g. a deleted user)', async () => {
    const { app, bea, cai, create, call, filesDir } = await setup();
    const { sticker } = (await create(bea)).json();
    await call('PUT', `/api/stickers/${sticker.id}/favorite`, cai);
    await call('DELETE', `/api/stickers/${sticker.id}`, bea);
    const db = (app as unknown as { db: import('../src/db.js').DB }).db;
    db.prepare("DELETE FROM users WHERE username = 'cai'").run(); // favorites cascade, no purge yet
    expect(db.prepare('SELECT deleted_at FROM stickers WHERE id = ?').get(sticker.id)).toBeTruthy();
    // registering the routes again on the same database and files is what a restart does
    const other = Fastify();
    registerStickerRoutes(other, db, testConfig({ filesDir }));
    await other.ready();
    await other.close();
    expect(db.prepare('SELECT 1 FROM stickers WHERE id = ?').get(sticker.id)).toBeUndefined();
  });

  it('personal packs cannot be deleted as packs and do not count against the pack limit', async () => {
    const { app, ana, bea, create, call, filesDir } = await setup();
    await create(bea);
    expect((await call('GET', '/api/stickers', ana)).json().packs).toEqual([]);
    const folder = readdirSync(join(filesDir, 'stickers', 'personales'))[0]!;
    const db = (app as unknown as { db: import('../src/db.js').DB }).db;
    const row = db.prepare('SELECT id FROM sticker_packs WHERE personal = 1').get() as { id: string };
    expect((await call('DELETE', `/api/stickers/packs/${row.id}`, ana)).statusCode).toBe(404);
    expect(folder).toMatch(/^bea-/);
    expect(readdirSync(join(filesDir, 'stickers', 'personales'))).toHaveLength(1);
  });

  it('caches images for an hour, then revalidates (ETag/304) so a deleted sticker stops showing', async () => {
    const { bea, cai, create, call, app } = await setup();
    const { sticker } = (await create(bea)).json();
    const first = await call('GET', `/api/stickers/${sticker.id}/image`, cai);
    expect(first.headers['cache-control']).toBe('private, max-age=3600, stale-while-revalidate=86400');
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const cond = () =>
      app.inject({ method: 'GET', url: `/api/stickers/${sticker.id}/image`, headers: { cookie: cai, 'if-none-match': etag } });
    expect((await cond()).statusCode).toBe(304);
    await call('DELETE', `/api/stickers/${sticker.id}`, bea);
    expect((await cond()).statusCode).toBe(404); // a matching ETag does not resurrect it
  });

  it('removes the sticker row when its file is deleted by hand (disk coherence)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { bea, create, mine, filesDir } = await setup();
    await create(bea);
    const dir = join(filesDir, 'stickers', 'personales', readdirSync(join(filesDir, 'stickers', 'personales'))[0]!);
    for (const f of readdirSync(dir)) rmSync(join(dir, f));
    vi.setSystemTime(Date.now() + 6000);
    expect((await mine(bea)).personal).toEqual([]);
    // creating again recreates the personal pack
    vi.setSystemTime(Date.now() + 6000);
    expect((await create(bea)).statusCode).toBe(201);
    expect((await mine(bea)).personal).toHaveLength(1);
  });
});
