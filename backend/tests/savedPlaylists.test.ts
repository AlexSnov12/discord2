import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';
import { createFakeYtDlp, type FakeYtDlp } from './fakeYtDlp.js';
import { clearImportCache } from '../src/playlistImport.js';
import { createDatabase, type DB } from '../src/db.js';

const LIST = 'https://www.youtube.com/playlist?list=PLabcdefghijk123';
const flat = (titles: string[]) => ({
  title: 'Mi lista',
  uploader: 'Ana',
  entries: titles.map((t, i) => ({
    id: String(i).padStart(11, 'a'),
    title: t,
    channel: 'Canal',
    duration: 60 + i,
    thumbnails: [{ url: `https://i.ytimg.com/vi/${i}/hq.jpg` }],
  })),
});

describe('saved playlists API', () => {
  let fake: FakeYtDlp;
  let app: FastifyInstance;
  let db: DB;
  let admin: string;
  let ana: string;
  let beto: string;

  beforeEach(async () => {
    clearImportCache();
    fake = createFakeYtDlp();
    ({ app, db } = await buildRestApp(testConfig({ ytDlpPath: fake.bin })));
    admin = await registerAndGetCookie(app, 'admin1'); // first user = admin
    ana = await registerAndGetCookie(app, 'ana');
    beto = await registerAndGetCookie(app, 'beto');
    fake.setJson(flat(['Uno', 'Dos', 'Tres']));
  });
  afterEach(async () => {
    await app.close();
  });

  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, cookie?: string, payload?: unknown) =>
    app.inject({ method, url, headers: cookie ? { cookie } : {}, payload: payload as never });

  it('requires authentication on every route', async () => {
    expect((await call('GET', '/api/playlists')).statusCode).toBe(401);
    expect((await call('POST', '/api/playlists', undefined, { url: LIST })).statusCode).toBe(401);
    expect((await call('DELETE', '/api/playlists/1')).statusCode).toBe(401);
  });

  it('saves a playlist locally with ordered tracks and lists it', async () => {
    const res = await call('POST', '/api/playlists', ana, { url: LIST });
    expect(res.statusCode).toBe(201);
    const saved = res.json();
    expect(saved).toMatchObject({ name: 'Mi lista', source: 'youtube', trackCount: 3, totalDurationSec: 183, createdBy: 'ana', canDelete: true });
    expect(saved.tracks.map((t: { title: string }) => t.title)).toEqual(['Uno', 'Dos', 'Tres']);
    expect(saved.tracks[0]).toMatchObject({ channel: 'Canal', durationSec: 60, thumbnail: 'https://i.ytimg.com/vi/0/hq.jpg' });

    const list = (await call('GET', '/api/playlists', beto)).json().playlists;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Mi lista', trackCount: 3, canDelete: false });
    expect(list[0].thumbnail).toBe('https://i.ytimg.com/vi/0/hq.jpg');
  });

  it('saves the current queue as a new list and appends songs to saved lists', async () => {
    const queue = [
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Primera' },
      { url: 'https://example.com/audio.mp3', title: 'Segunda' },
      { url: 'javascript:alert(1)', title: 'Mala' },
    ];
    const res = await call('POST', '/api/playlists/queue', ana, { name: ' Cola del viernes ', tracks: queue });
    expect(res.statusCode).toBe(201);
    const saved = res.json();
    expect(saved).toMatchObject({ name: 'Cola del viernes', source: 'paste', trackCount: 2, canDelete: true });
    expect(saved.tracks.map((t: { title: string }) => t.title)).toEqual(['Primera', 'Segunda']);
    expect(saved.tracks[0]).toMatchObject({ status: 'added', thumbnail: 'https://i.ytimg.com/vi/aaaaaaaaaaa/mqdefault.jpg' });
    expect(saved.tracks[1].thumbnail).toBeNull();
    expect((await call('POST', '/api/playlists/queue', ana, { name: 'x', tracks: [queue[2]] })).statusCode).toBe(400);

    const added = await call('POST', `/api/playlists/${saved.id}/items`, beto, { url: 'https://youtu.be/bbbbbbbbbbb', title: 'Tercera' });
    expect(added.statusCode).toBe(201);
    expect(added.json().tracks.map((t: { title: string }) => t.title)).toEqual(['Primera', 'Segunda', 'Tercera']);
    expect((await call('POST', `/api/playlists/${saved.id}/items`, beto, { url: 'ftp://x' })).statusCode).toBe(400);
    expect((await call('POST', '/api/playlists/9999/items', beto, { url: 'https://youtu.be/bbbbbbbbbbb' })).statusCode).toBe(404);
  });

  it('keeps songs added by hand when a YouTube list is refreshed', async () => {
    const id = (await call('POST', '/api/playlists', ana, { url: LIST })).json().id;
    await call('POST', `/api/playlists/${id}/items`, ana, { url: 'https://youtu.be/ccccccccccc', title: 'Extra' });
    fake.setJson(flat(['Uno', 'Dos', 'Tres', 'Cuatro']));
    const refreshed = await call('POST', `/api/playlists/${id}/refresh`, ana);
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().tracks.map((t: { title: string }) => t.title)).toEqual(['Uno', 'Dos', 'Tres', 'Cuatro', 'Extra']);
  });

  it('serves tracks from the database without calling yt-dlp again', async () => {
    const id = (await call('POST', '/api/playlists', ana, { url: LIST, name: '  Fiesta ' })).json().id;
    fake.setJson({}); // any further yt-dlp call would now yield garbage
    const calls = () => (db.prepare('SELECT COUNT(*) AS n FROM saved_playlist_items').get() as { n: number }).n;
    const detail = (await call('GET', `/api/playlists/${id}`, beto)).json();
    expect(detail.name).toBe('Fiesta');
    expect(detail.tracks).toHaveLength(3);
    expect(calls()).toBe(3);
  });

  it('rejects invalid, non-YouTube and duplicate playlists', async () => {
    expect((await call('POST', '/api/playlists', ana, { url: 'https://example.com/playlist?list=PLabcdefghijk123' })).statusCode).toBe(400);
    expect((await call('POST', '/api/playlists', ana, { url: 'file:///etc/passwd' })).statusCode).toBe(400);
    expect((await call('POST', '/api/playlists', ana, { url: LIST })).statusCode).toBe(201);
    const dup = await call('POST', '/api/playlists', beto, { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijk123' });
    expect(dup.statusCode).toBe(409);
    expect((await call('GET', '/api/playlists', ana)).json().playlists).toHaveLength(1);
  });

  it('reports import failures without saving anything', async () => {
    fake.setJson(flat([]));
    expect((await call('POST', '/api/playlists', ana, { url: LIST })).statusCode).toBe(422);
    expect((db.prepare('SELECT COUNT(*) AS n FROM saved_playlists').get() as { n: number }).n).toBe(0);
  });

  it('refresh re-imports on demand and replaces the stored tracks', async () => {
    const id = (await call('POST', '/api/playlists', ana, { url: LIST })).json().id;
    fake.setJson(flat(['Nueva A', 'Nueva B']));
    const res = await call('POST', `/api/playlists/${id}/refresh`, beto);
    expect(res.statusCode).toBe(200);
    expect(res.json().tracks.map((t: { title: string }) => t.title)).toEqual(['Nueva A', 'Nueva B']);
    expect(res.json().trackCount).toBe(2);
    expect((await call('POST', '/api/playlists/999/refresh', beto)).statusCode).toBe(404);
  });

  it('a failed refresh keeps the previous tracks', async () => {
    const id = (await call('POST', '/api/playlists', ana, { url: LIST })).json().id;
    fake.setJson({ entries: [] });
    expect((await call('POST', `/api/playlists/${id}/refresh`, ana)).statusCode).toBe(422);
    expect((await call('GET', `/api/playlists/${id}`, ana)).json().tracks).toHaveLength(3);
  });

  it('only the creator or an admin can delete; deleting removes the tracks', async () => {
    const id = (await call('POST', '/api/playlists', ana, { url: LIST })).json().id;
    expect((await call('DELETE', `/api/playlists/${id}`, beto)).statusCode).toBe(403);
    expect((await call('DELETE', `/api/playlists/${id}`, ana)).statusCode).toBe(204);
    expect((db.prepare('SELECT COUNT(*) AS n FROM saved_playlist_items').get() as { n: number }).n).toBe(0);
    expect((await call('DELETE', `/api/playlists/${id}`, ana)).statusCode).toBe(404);

    clearImportCache();
    const id2 = (await call('POST', '/api/playlists', beto, { url: LIST })).json().id;
    expect((await call('GET', '/api/playlists', admin)).json().playlists[0].canDelete).toBe(true);
    expect((await call('DELETE', `/api/playlists/${id2}`, admin)).statusCode).toBe(204);
  });
});

describe('saved playlists migration', () => {
  it('adds the tables to an existing database without touching its data, and is idempotent', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'db-migrate-')), 'old.db');
    const old = new Database(path);
    old.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at INTEGER NOT NULL);
      CREATE TABLE channels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (name, type));
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE playlist_items (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, title TEXT NOT NULL, added_by INTEGER, position INTEGER NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO users (username, password_hash, role, created_at) VALUES ('vieja', 'x', 'admin', 1);
      INSERT INTO channels (name, type, position, created_at) VALUES ('general', 'text', 0, 1);
      INSERT INTO playlist_items (url, title, position, created_at) VALUES ('https://example.com/a.mp3', 'A', 0, 1);
    `);
    old.close();

    const db = createDatabase(path);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['saved_playlists', 'saved_playlist_items']));
    expect(db.prepare('SELECT username FROM users').all()).toEqual([{ username: 'vieja' }]);
    expect(db.prepare('SELECT title FROM playlist_items').all()).toEqual([{ title: 'A' }]);
    db.prepare("INSERT INTO saved_playlists (name, source_url, created_by, created_at, updated_at) VALUES ('L', 'u', 1, 1, 1)").run();
    db.prepare("INSERT INTO saved_playlist_items (playlist_id, position, url, title, created_at) VALUES (1, 0, 'https://x.y/z', 'T', 1)").run();
    db.close();

    const again = createDatabase(path);
    expect((again.prepare('SELECT COUNT(*) AS n FROM saved_playlist_items').get() as { n: number }).n).toBe(1);
    again.prepare('DELETE FROM saved_playlists').run();
    expect((again.prepare('SELECT COUNT(*) AS n FROM saved_playlist_items').get() as { n: number }).n).toBe(0);
    again.close();
  });
});
