import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import type { DB } from '../src/db.js';
import { register, registerAndGetCookie, sessionCookie, testConfig } from './helpers.js';
import { sizedWebp } from './stickerFixtures.js';

describe('Stickers activity: gallery, created packs and bar', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function setup(overrides: Parameters<typeof testConfig>[0] = {}) {
    const filesDir = mkdtempSync(join(tmpdir(), 'd2-collections-'));
    dirs.push(filesDir);
    const app = buildApp(testConfig({ filesDir, stickerPersonalCooldownMs: 0, ...overrides }));
    await app.ready();
    apps.push(app);
    const db = (app as unknown as { db: DB }).db;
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
    const sticker = async (cookie: string, name: string) =>
      (await call('POST', `/api/stickers/personal?name=${encodeURIComponent(name)}`, cookie, sizedWebp(64, 64))).json().sticker.id as string;
    return { app, db, ana, bea, cai, call, sticker };
  }

  it('requires authentication', async () => {
    const { call } = await setup();
    expect((await call('GET', '/api/stickers/gallery')).statusCode).toBe(401);
    expect((await call('GET', '/api/stickers/collections')).statusCode).toBe(401);
    expect((await call('POST', '/api/stickers/collections', undefined, { name: 'x', stickerIds: [] })).statusCode).toBe(401);
    expect((await call('PUT', '/api/stickers/collections/aaaaaaaa-bbbb/bar')).statusCode).toBe(401);
  });

  it('shows every created sticker to everyone, grouped by author, without deleted ones', async () => {
    const { bea, cai, call, sticker } = await setup();
    const b1 = await sticker(bea, 'Uno');
    const c1 = await sticker(cai, 'Gato');
    const b2 = await sticker(bea, 'Dos');
    const { authors } = (await call('GET', '/api/stickers/gallery', cai)).json();
    expect(authors.map((a: { username: string }) => a.username)).toEqual(['bea', 'cai']);
    expect(authors[0].stickers.map((s: { id: string }) => s.id)).toEqual([b1, b2]);
    expect(authors[1].stickers[0]).toMatchObject({ id: c1, name: 'Gato', animated: false, hasSound: false });
    await call('DELETE', `/api/stickers/${b1}`, bea);
    const after = (await call('GET', '/api/stickers/gallery', cai)).json().authors;
    expect(after[0].stickers.map((s: { id: string }) => s.id)).toEqual([b2]);
  });

  it('creates a pack from anyone\'s stickers, validates it and lists it for everyone', async () => {
    const { bea, cai, call, sticker } = await setup({ stickerCollectionSizeMax: 3, stickerCollectionsMax: 1 });
    const b1 = await sticker(bea, 'Uno');
    const c1 = await sticker(cai, 'Gato');
    const bad = [
      { name: '  ', stickerIds: [b1] },
      { name: 'Vacío', stickerIds: [] },
      { name: 'Raro', stickerIds: ['aaaaaaaa-0000'] },
      { name: 'Malo', stickerIds: 'b1' },
    ];
    for (const body of bad) expect((await call('POST', '/api/stickers/collections', bea, body)).statusCode).toBe(400);
    expect((await call('POST', '/api/stickers/collections', bea, { name: 'Grande', stickerIds: [b1, c1, 'x', 'y'] })).statusCode).toBe(409);

    const res = await call('POST', '/api/stickers/collections', bea, { name: 'Mi\npack', stickerIds: [c1, b1, c1], coverId: b1 });
    expect(res.statusCode).toBe(201);
    const { collection } = res.json();
    expect(collection).toMatchObject({ name: 'Mi', username: 'bea', coverId: b1, inBar: false });
    expect(collection.stickers.map((s: { id: string }) => s.id)).toEqual([c1, b1]);
    expect((await call('POST', '/api/stickers/collections', bea, { name: 'Otro', stickerIds: [b1] })).statusCode).toBe(409);

    const list = (await call('GET', '/api/stickers/collections', cai)).json().collections;
    expect(list.map((c: { id: string }) => c.id)).toEqual([collection.id]);
  });

  it('only the author or an admin edits or deletes a pack; deleting it keeps the stickers', async () => {
    const { ana, bea, cai, call, sticker } = await setup();
    const b1 = await sticker(bea, 'Uno');
    const b2 = await sticker(bea, 'Dos');
    const { collection } = (await call('POST', '/api/stickers/collections', bea, { name: 'P', stickerIds: [b1] })).json();
    const url = `/api/stickers/collections/${collection.id}`;
    expect((await call('PATCH', url, cai, { name: 'Robado' })).statusCode).toBe(403);
    expect((await call('DELETE', url, cai)).statusCode).toBe(403);
    expect((await call('PATCH', '/api/stickers/collections/aaaaaaaa-0000', bea, { name: 'x' })).statusCode).toBe(404);

    const edited = await call('PATCH', url, bea, { name: 'Nuevo', stickerIds: [b2, b1], coverId: b1 });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().collection).toMatchObject({ name: 'Nuevo', coverId: b1 });
    expect(edited.json().collection.stickers.map((s: { id: string }) => s.id)).toEqual([b2, b1]);
    // a cover that is not in the pack falls back to the first sticker
    expect((await call('PATCH', url, bea, { coverId: 'aaaaaaaa-0000' })).json().collection.coverId).toBe(b2);

    expect((await call('PATCH', url, ana, { name: 'Admin' })).statusCode).toBe(200);
    expect((await call('DELETE', url, ana)).statusCode).toBe(200);
    expect((await call('GET', '/api/stickers/collections', bea)).json().collections).toEqual([]);
    expect((await call('GET', `/api/stickers/${b1}/image`, cai)).statusCode).toBe(200);
  });

  it('a deleted sticker leaves created packs and stops being their cover', async () => {
    const { bea, cai, call, sticker } = await setup();
    const b1 = await sticker(bea, 'Uno');
    const c1 = await sticker(cai, 'Gato');
    const { collection } = (await call('POST', '/api/stickers/collections', cai, { name: 'P', stickerIds: [b1, c1], coverId: b1 })).json();
    await call('PUT', `/api/stickers/${b1}/favorite`, cai); // kept in cai's favorites
    await call('DELETE', `/api/stickers/${b1}`, bea);
    const [after] = (await call('GET', '/api/stickers/collections', cai)).json().collections;
    expect(after.id).toBe(collection.id);
    expect(after.stickers.map((s: { id: string }) => s.id)).toEqual([c1]);
    expect(after.coverId).toBe(c1);
    // a deleted sticker cannot be put back into a pack
    expect((await call('PATCH', `/api/stickers/collections/${collection.id}`, cai, { stickerIds: [b1, c1] })).statusCode).toBe(400);
    // a pack left empty stays, for its author to refill
    await call('DELETE', `/api/stickers/${c1}`, cai);
    const [empty] = (await call('GET', '/api/stickers/collections', cai)).json().collections;
    expect(empty).toMatchObject({ coverId: null, stickers: [] });
  });

  it('each person adds packs to their own bar, listed in order with ?bar=1', async () => {
    const { bea, cai, call, sticker } = await setup();
    const b1 = await sticker(bea, 'Uno');
    const p1 = (await call('POST', '/api/stickers/collections', bea, { name: 'A', stickerIds: [b1] })).json().collection.id;
    const p2 = (await call('POST', '/api/stickers/collections', bea, { name: 'B', stickerIds: [b1] })).json().collection.id;
    expect((await call('PUT', '/api/stickers/collections/aaaaaaaa-0000/bar', cai)).statusCode).toBe(404);
    expect((await call('PUT', `/api/stickers/collections/${p2}/bar`, cai)).statusCode).toBe(204);
    expect((await call('PUT', `/api/stickers/collections/${p1}/bar`, cai)).statusCode).toBe(204);
    expect((await call('PUT', `/api/stickers/collections/${p1}/bar`, cai)).statusCode).toBe(204); // idempotent

    const bar = (await call('GET', '/api/stickers/collections?bar=1', cai)).json().collections;
    expect(bar.map((c: { name: string }) => c.name)).toEqual(['B', 'A']);
    expect(bar[0].stickers.map((s: { id: string }) => s.id)).toEqual([b1]);
    expect((await call('GET', '/api/stickers/collections?bar=1', bea)).json().collections).toEqual([]);
    const forCai = (await call('GET', '/api/stickers/collections', cai)).json().collections;
    expect(forCai.map((c: { inBar: boolean }) => c.inBar)).toEqual([true, true]);

    expect((await call('DELETE', `/api/stickers/collections/${p2}/bar`, cai)).statusCode).toBe(204);
    expect((await call('GET', '/api/stickers/collections?bar=1', cai)).json().collections.map((c: { name: string }) => c.name)).toEqual(['A']);
    // deleting the pack takes it out of every bar
    await call('DELETE', `/api/stickers/collections/${p1}`, bea);
    expect((await call('GET', '/api/stickers/collections?bar=1', cai)).json().collections).toEqual([]);
  });

  it('imported pack stickers can go into a created pack, and the pack loses them with the import', async () => {
    const { db, bea, ana, call } = await setup();
    db.prepare("INSERT INTO sticker_packs (id, name, dir, created_at) VALUES ('aaaaaaaa-9999', 'Pub', 'pub', 1)").run();
    db.prepare("INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size) VALUES ('aaaaaaaa-0001', 'aaaaaaaa-9999', 0, 'a.webp', 'image/webp', 1)").run();
    const res = await call('POST', '/api/stickers/collections', bea, { name: 'Mix', stickerIds: ['aaaaaaaa-0001'] });
    expect(res.statusCode).toBe(201);
    // the imported pack is not in the gallery (only stickers made by people are)
    expect((await call('GET', '/api/stickers/gallery', bea)).json().authors).toEqual([]);
    expect((await call('DELETE', '/api/stickers/packs/aaaaaaaa-9999', ana)).statusCode).toBe(200);
    expect((await call('GET', '/api/stickers/collections', bea)).json().collections[0].stickers).toEqual([]);
  });
});
