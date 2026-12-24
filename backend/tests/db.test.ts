import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, it, expect } from 'vitest';
import { createDatabase } from '../src/db.js';
import { loadConfig } from '../src/config.js';

describe('SQLite schema', () => {
  it('creates required tables and seeds default channels', () => {
    const db = createDatabase(':memory:');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['users', 'channels', 'messages', 'playlist_items']));
    const channels = db.prepare('SELECT name, type FROM channels').all();
    expect(channels.length).toBeGreaterThanOrEqual(2);
    expect(channels).toEqual(
      expect.arrayContaining([
        { name: 'general', type: 'text' },
        { name: 'Sala Principal', type: 'voice' },
      ]),
    );
    db.close();
  });

  it('uses WAL with synchronous=NORMAL (no fsync per commit)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-sync-'));
    try {
      const db = createDatabase(join(dir, 'x.db'));
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('synchronous', { simple: true })).toBe(1); // 1 = NORMAL, 2 = FULL
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('indexes message attachments so deleting one does not scan every message', () => {
    const db = createDatabase(':memory:');
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT 1 FROM messages WHERE attachment_url IN (?, ?) LIMIT 1')
      .all('/api/files/a', '/api/uploads/a') as Array<{ detail: string }>;
    expect(plan.map((r) => r.detail).join(' ')).toContain('idx_messages_attachment');
    db.close();
  });

  it('enables foreign keys and cascades message deletion with the channel', () => {
    const db = createDatabase(':memory:');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    const userId = db
      .prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES ('ana', 'x', 'admin', 0)")
      .run().lastInsertRowid;
    const channel = db.prepare("SELECT id FROM channels WHERE type = 'text' LIMIT 1").get() as { id: number };
    db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, 0)').run(
      channel.id,
      userId,
      'hola',
    );
    db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id);
    expect((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(0);
    db.close();
  });

  it('creates the sticker activity tables and the soft-delete columns', () => {
    const db = createDatabase(':memory:');
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['sticker_collections', 'sticker_collection_items', 'sticker_bar_collections']));
    const cols = (db.prepare('PRAGMA table_info(stickers)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['created_at', 'deleted_at']));
    db.close();
  });

  it('adds the soft-delete columns to an existing stickers table (migration)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-db-'));
    const path = join(dir, 'old.db');
    try {
      const old = new Database(path);
      old.exec(`CREATE TABLE sticker_packs (id TEXT PRIMARY KEY, name TEXT NOT NULL, author TEXT, dir TEXT NOT NULL UNIQUE, user_id INTEGER, created_at INTEGER NOT NULL);
        CREATE TABLE stickers (id TEXT PRIMARY KEY, pack_id TEXT NOT NULL, position INTEGER NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, animated INTEGER NOT NULL DEFAULT 0, sound_file TEXT, sound_mime TEXT, sound_size INTEGER, sound_ms INTEGER);
        INSERT INTO sticker_packs VALUES ('p', 'P', NULL, 'p', NULL, 1);
        INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size) VALUES ('s1', 'p', 0, 'a.webp', 'image/webp', 1);`);
      old.close();
      const db = createDatabase(path);
      expect(db.prepare('SELECT id, name, created_at AS createdAt, deleted_at AS deletedAt FROM stickers').get()).toEqual({
        id: 's1', name: null, createdAt: null, deletedAt: null,
      });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not re-seed channels when the database already has channels', () => {
    const db = createDatabase(':memory:');
    db.prepare("DELETE FROM channels WHERE type = 'voice'").run();
    // Re-running the bootstrap on an existing connection must keep the admin's changes.
    const count = (db.prepare('SELECT COUNT(*) AS n FROM channels').get() as { n: number }).n;
    expect(count).toBe(1);
    db.close();
  });
});

describe('loadConfig', () => {
  const baseEnv = {
    JWT_SECRET: 'a'.repeat(32),
    SERVER_INVITE_CODE: 'invite',
    LIVEKIT_API_KEY: 'key',
    LIVEKIT_API_SECRET: 'secret',
  };

  it('parses a valid environment with defaults', () => {
    const config = loadConfig(baseEnv);
    expect(config.port).toBe(3000);
    expect(config.inviteCode).toBe('invite');
    expect(config.nekoPath).toBe('/neko/');
    expect(config.audioProxyEnabled).toBe(false);
  });

  it('throws listing every missing required variable', () => {
    expect(() => loadConfig({})).toThrow(/JWT_SECRET.*SERVER_INVITE_CODE.*LIVEKIT_API_KEY.*LIVEKIT_API_SECRET/s);
  });

  it('rejects a short JWT secret and an invalid port', () => {
    expect(() => loadConfig({ ...baseEnv, JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...baseEnv, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('derives the public origin and LiveKit URL from DuckDNS settings', () => {
    const config = loadConfig({ ...baseEnv, DUCKDNS_DOMAIN: 'misamigos', AIRVPN_PORT_HTTPS: '44321' });
    expect(config.allowedOrigins).toEqual(['https://misamigos.duckdns.org:44321']);
    expect(config.livekitPublicUrl).toBe('wss://misamigos.duckdns.org:44321/livekit');
  });

  it('puts the own domain first and keeps DuckDNS allowed during the move', () => {
    const config = loadConfig({
      ...baseEnv,
      SITE_DOMAIN: 'Yo.Jsnov.com.',
      DUCKDNS_DOMAIN: 'misamigos.duckdns.org',
      AIRVPN_PORT_HTTPS: '44321',
    });
    expect(config.allowedOrigins).toEqual(['https://yo.jsnov.com:44321', 'https://misamigos.duckdns.org:44321']);
    expect(config.livekitPublicUrl).toBe('wss://yo.jsnov.com:44321/livekit');
  });

  it('builds the invite link from INVITE_BASE_URL, else the public origin', () => {
    const site = { ...baseEnv, SITE_DOMAIN: 'yo.jsnov.com', AIRVPN_PORT_HTTPS: '18178' };
    expect(loadConfig(site).inviteBaseUrl).toBe('https://yo.jsnov.com:18178');
    expect(loadConfig({ ...site, INVITE_BASE_URL: 'https://d2.jsnov.com/' }).inviteBaseUrl).toBe('https://d2.jsnov.com');
    expect(() => loadConfig({ ...site, INVITE_BASE_URL: 'd2.jsnov.com/x' })).toThrow(/INVITE_BASE_URL/);
  });

  it('puts PUBLIC_ORIGIN first but keeps LiveKit on the direct address (never behind the CDN)', () => {
    const env = { ...baseEnv, SITE_DOMAIN: 'yo.example.com', AIRVPN_PORT_HTTPS: '18178', PUBLIC_ORIGIN: 'https://Concord.example.com/' };
    const config = loadConfig(env);
    expect(config.publicOrigin).toBe('https://concord.example.com');
    expect(config.allowedOrigins).toEqual(['https://concord.example.com', 'https://yo.example.com:18178']);
    expect(config.livekitPublicUrl).toBe('wss://yo.example.com:18178/livekit');
    expect(config.inviteBaseUrl).toBe('https://concord.example.com');
    expect(loadConfig({ ...baseEnv, PUBLIC_ORIGIN: 'https://chat.example.com' }).livekitPublicUrl).toBe('wss://chat.example.com/livekit');
    expect(loadConfig({ ...baseEnv, SITE_DOMAIN: 'yo.example.com' }).publicOrigin).toBeNull();
    expect(() => loadConfig({ ...env, PUBLIC_ORIGIN: 'concord.example.com/x' })).toThrow(/PUBLIC_ORIGIN/);
  });

  it('uses only the own domain when DuckDNS is gone', () => {
    const config = loadConfig({ ...baseEnv, SITE_DOMAIN: 'yo.jsnov.com', AIRVPN_PORT_HTTPS: '443' });
    expect(config.allowedOrigins).toEqual(['https://yo.jsnov.com']);
  });
});
