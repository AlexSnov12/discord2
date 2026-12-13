import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createDatabase, type DB } from '../src/db.js';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';

describe('NSFW channels: migration', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'd2-nsfw-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds channels.nsfw (default 0) and nsfw_acks to a database created before 2.8', () => {
    const path = join(dir, 'old.db');
    // Shape of the channels table before the NSFW flag existed, with data in it.
    const old = new Database(path);
    old.exec(`
      CREATE TABLE channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'voice')), position INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, UNIQUE (name, type));
      INSERT INTO channels (name, type, position, created_at) VALUES ('viejo', 'text', 0, 1);
    `);
    old.close();

    const db = createDatabase(path);
    const cols = db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string; dflt_value: string; notnull: number }>;
    expect(cols.find((c) => c.name === 'nsfw')).toMatchObject({ dflt_value: '0', notnull: 1 });
    expect(db.prepare("SELECT name, nsfw FROM channels WHERE name = 'viejo'").get()).toEqual({ name: 'viejo', nsfw: 0 });
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toContain('nsfw_acks');
    db.close();

    // Opening it again is a no-op (the migration is idempotent).
    const again = createDatabase(path);
    expect((again.prepare('SELECT COUNT(*) AS n FROM channels').get() as { n: number }).n).toBe(1);
    again.close();
  });

  it('removes confirmations together with their channel or user', () => {
    const db = createDatabase(':memory:');
    const userId = Number(
      db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('ana', 'x', 0)").run().lastInsertRowid,
    );
    const channelId = Number(
      db.prepare("INSERT INTO channels (name, type, created_at, nsfw) VALUES ('+18', 'text', 0, 1)").run().lastInsertRowid,
    );
    db.prepare('INSERT INTO nsfw_acks (user_id, channel_id, accepted_at) VALUES (?, ?, 0)').run(userId, channelId);
    db.prepare('DELETE FROM channels WHERE id = ?').run(channelId);
    expect((db.prepare('SELECT COUNT(*) AS n FROM nsfw_acks').get() as { n: number }).n).toBe(0);
    db.close();
  });
});

describe('NSFW channels: API', () => {
  let app: FastifyInstance;
  let db: DB;
  let adminCookie: string;
  let memberCookie: string;

  beforeEach(async () => {
    ({ app, db } = await buildRestApp(testConfig()));
    adminCookie = await registerAndGetCookie(app, 'admin1');
    memberCookie = await registerAndGetCookie(app, 'member1');
  });
  afterEach(async () => {
    await app.close();
  });

  const create = (payload: Record<string, unknown>, cookie = adminCookie) =>
    app.inject({ method: 'POST', url: '/api/channels', headers: { cookie }, payload });
  const createNsfw = async () => {
    const res = await create({ name: 'adultos', type: 'text', nsfw: true });
    expect(res.statusCode).toBe(201);
    return (res.json() as { channel: { id: number } }).channel.id;
  };
  const userId = (name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;

  it('creates text channels with the flag and lists it for every channel', async () => {
    const res = await create({ name: 'adultos', type: 'text', nsfw: true });
    expect(res.statusCode).toBe(201);
    expect(res.json().channel).toMatchObject({ name: 'adultos', type: 'text', nsfw: true });

    const plain = await create({ name: 'charla', type: 'text' });
    expect(plain.json().channel).toMatchObject({ name: 'charla', nsfw: false });

    const list = (await app.inject({ method: 'GET', url: '/api/channels', headers: { cookie: memberCookie } })).json() as {
      channels: Array<{ name: string; nsfw: boolean }>;
    };
    expect(list.channels.find((c) => c.name === 'adultos')?.nsfw).toBe(true);
    expect(list.channels.every((c) => typeof c.nsfw === 'boolean')).toBe(true);
  });

  it('validates the flag: only text channels, only booleans', async () => {
    expect((await create({ name: 'sala', type: 'voice', nsfw: true })).statusCode).toBe(400);
    expect((await create({ name: 'raro', type: 'text', nsfw: 'quizá' })).statusCode).toBe(400);
    expect((await create({ name: 'otro', type: 'text', nsfw: true }, memberCookie)).statusCode).toBe(403);
    // A voice channel without the flag is still fine.
    expect((await create({ name: 'sala', type: 'voice', nsfw: false })).statusCode).toBe(201);
  });

  it('PATCH changes the flag of an existing text channel (admin only)', async () => {
    const general = (db.prepare("SELECT id FROM channels WHERE name = 'general'").get() as { id: number }).id;
    const voice = (db.prepare("SELECT id FROM channels WHERE type = 'voice'").get() as { id: number }).id;
    const patch = (id: number, payload: unknown, cookie = adminCookie) =>
      app.inject({ method: 'PATCH', url: `/api/channels/${id}`, headers: { cookie }, payload: payload as object });

    expect((await patch(general, { nsfw: true }, memberCookie)).statusCode).toBe(403);
    expect((await patch(voice, { nsfw: true })).statusCode).toBe(400);
    expect((await patch(9999, { nsfw: true })).statusCode).toBe(404);
    expect((await patch(general, {})).statusCode).toBe(400);

    const on = await patch(general, { nsfw: true });
    expect(on.statusCode).toBe(200);
    expect(on.json().channel).toMatchObject({ id: general, nsfw: true });
    expect(db.prepare('SELECT nsfw FROM channels WHERE id = ?').get(general)).toEqual({ nsfw: 1 });

    // Accepted, turned off and on again: everyone is asked again.
    await app.inject({ method: 'PUT', url: `/api/channels/${general}/nsfw-ack`, headers: { cookie: memberCookie } });
    expect((await patch(general, { nsfw: false })).json().channel.nsfw).toBe(false);
    await patch(general, { nsfw: true });
    const acks = await app.inject({ method: 'GET', url: '/api/channels/nsfw-acks', headers: { cookie: memberCookie } });
    expect(acks.json()).toEqual({ channelIds: [] });
  });

  it('withholds messages and pins until the user accepts, and remembers it per user and channel', async () => {
    const channelId = await createNsfw();
    db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)').run(
      channelId,
      userId('admin1'),
      'contenido',
      Date.now(),
    );
    const messages = (cookie: string) =>
      app.inject({ method: 'GET', url: `/api/channels/${channelId}/messages`, headers: { cookie } });
    const pins = (cookie: string) => app.inject({ method: 'GET', url: `/api/channels/${channelId}/pins`, headers: { cookie } });
    const acks = async (cookie: string) =>
      ((await app.inject({ method: 'GET', url: '/api/channels/nsfw-acks', headers: { cookie } })).json() as { channelIds: number[] })
        .channelIds;

    const blocked = await messages(memberCookie);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ code: 'NSFW_NOT_ACCEPTED' });
    expect(blocked.body).not.toContain('contenido');
    expect((await pins(memberCookie)).statusCode).toBe(403);
    expect(await acks(memberCookie)).toEqual([]);

    const ok = await app.inject({ method: 'PUT', url: `/api/channels/${channelId}/nsfw-ack`, headers: { cookie: memberCookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ channelId, accepted: true });
    // Accepting twice is harmless.
    expect((await app.inject({ method: 'PUT', url: `/api/channels/${channelId}/nsfw-ack`, headers: { cookie: memberCookie } })).statusCode).toBe(200);

    expect(await acks(memberCookie)).toEqual([channelId]);
    const visible = await messages(memberCookie);
    expect(visible.statusCode).toBe(200);
    expect(visible.json().messages[0]).toMatchObject({ content: 'contenido' });
    expect((await pins(memberCookie)).statusCode).toBe(200);

    // Another user still has to accept on their own.
    expect((await messages(adminCookie)).statusCode).toBe(403);
    expect(await acks(adminCookie)).toEqual([]);
  });

  it('rejects confirmations for unknown, voice or non-NSFW channels and needs a session', async () => {
    const general = (db.prepare("SELECT id FROM channels WHERE name = 'general'").get() as { id: number }).id;
    const voice = (db.prepare("SELECT id FROM channels WHERE type = 'voice'").get() as { id: number }).id;
    const ack = (id: number, cookie?: string) =>
      app.inject({ method: 'PUT', url: `/api/channels/${id}/nsfw-ack`, headers: cookie ? { cookie } : {} });
    expect((await ack(general, memberCookie)).statusCode).toBe(400);
    expect((await ack(voice, memberCookie)).statusCode).toBe(404);
    expect((await ack(9999, memberCookie)).statusCode).toBe(404);
    expect((await ack(general)).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/channels/nsfw-acks' })).statusCode).toBe(401);
    // Ordinary channels are not affected.
    expect((await app.inject({ method: 'GET', url: `/api/channels/${general}/messages`, headers: { cookie: memberCookie } })).statusCode).toBe(200);
  });
});
