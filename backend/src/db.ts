import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type { Database } from 'better-sqlite3';
export type DB = Database.Database;

/**
 * SQL expression for the name shown to others: the display name when set, else the username.
 * `alias` is the `users` table alias of the query (a fixed identifier, never user input).
 */
export function userNameSql(alias: string): string {
  return `COALESCE(NULLIF(TRIM(${alias}.display_name), ''), ${alias}.username)`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT,
  avatar_url    TEXT,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  created_at    INTEGER NOT NULL
);

-- Login sessions: every session token carries the id ("sid"); signing out deletes the row,
-- which invalidates the token at once (HTTP and WebSocket). Expired rows are pruned on start.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id         TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

-- Avisos push (app Android, ntfy): un tópico secreto por sesión. Cerrar la sesión borra su tópico.
CREATE TABLE IF NOT EXISTS push_devices (
  session_id TEXT    PRIMARY KEY REFERENCES auth_sessions(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic      TEXT    NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);

CREATE TABLE IF NOT EXISTS channels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  type       TEXT    NOT NULL CHECK (type IN ('text', 'voice')),
  position   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (name, type)
);

CREATE TABLE IF NOT EXISTS messages (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id     INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content        TEXT    NOT NULL,
  attachment_url TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);

-- Reactions on chat messages: an emoji, or a sticker (removed automatically with its sticker).
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id   INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction_key TEXT    NOT NULL,
  sticker_id   TEXT    REFERENCES stickers(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, reaction_key)
);

CREATE TABLE IF NOT EXISTS chat_uploads (
  id         TEXT    PRIMARY KEY,
  mime_type  TEXT    NOT NULL,
  file_path  TEXT    NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_uploads_expires ON chat_uploads(expires_at);

CREATE TABLE IF NOT EXISTS chat_files (
  id            TEXT    PRIMARY KEY,
  original_name TEXT    NOT NULL,
  stored_path   TEXT    NOT NULL,
  folder        TEXT    NOT NULL,
  size          INTEGER NOT NULL,
  mime_type     TEXT    NOT NULL,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sticker_packs (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  author     TEXT,
  dir        TEXT    NOT NULL UNIQUE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stickers (
  id          TEXT    PRIMARY KEY,
  pack_id     TEXT    NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  file_name   TEXT    NOT NULL,
  mime_type   TEXT    NOT NULL,
  size        INTEGER NOT NULL,
  animated    INTEGER NOT NULL DEFAULT 0,
  sound_file  TEXT,
  sound_mime  TEXT,
  sound_size  INTEGER,
  sound_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stickers_pack ON stickers(pack_id, position);

CREATE TABLE IF NOT EXISTS sticker_favorites (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker_id TEXT    NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, sticker_id)
);

-- Packs made in the "Stickers" activity: they reference existing stickers (anyone's), no files of their own.
CREATE TABLE IF NOT EXISTS sticker_collections (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  cover_id   TEXT    REFERENCES stickers(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sticker_collection_items (
  collection_id TEXT    NOT NULL REFERENCES sticker_collections(id) ON DELETE CASCADE,
  sticker_id    TEXT    NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  PRIMARY KEY (collection_id, sticker_id)
);
CREATE INDEX IF NOT EXISTS idx_sticker_collection_items_sticker ON sticker_collection_items(sticker_id);

-- Created packs each person put in their sticker bar.
CREATE TABLE IF NOT EXISTS sticker_bar_collections (
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id TEXT    NOT NULL REFERENCES sticker_collections(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  PRIMARY KEY (user_id, collection_id)
);

CREATE TABLE IF NOT EXISTS playlist_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  url        TEXT    NOT NULL,
  title      TEXT    NOT NULL,
  added_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  position   INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_playlist_position ON playlist_items(position, id);

-- Saved playlists: the track list is stored locally so opening one never queries YouTube again.
CREATE TABLE IF NOT EXISTS saved_playlists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,
  source     TEXT    NOT NULL DEFAULT 'youtube' CHECK (source IN ('youtube', 'spotify', 'paste')),
  source_url TEXT    NOT NULL UNIQUE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_playlist_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES saved_playlists(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  url         TEXT    NOT NULL,
  title       TEXT    NOT NULL,
  channel     TEXT,
  duration_sec INTEGER,
  thumbnail   TEXT,
  created_at  INTEGER NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'ok',
  source_artist TEXT,
  source_title  TEXT,
  source_duration_sec INTEGER
);
CREATE INDEX IF NOT EXISTS idx_saved_items_playlist ON saved_playlist_items(playlist_id, position);
-- Last message each user has read per text channel ("Nuevos mensajes" marker, unread badges).
CREATE TABLE IF NOT EXISTS channel_reads (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id   INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);
-- Users who confirmed the adult-content warning of an NSFW text channel (asked once per user and channel).
CREATE TABLE IF NOT EXISTS nsfw_acks (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id  INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * Opens (or creates) the SQLite database, applies the schema and seeds
 * the default `#general` text channel and `Sala Principal` voice channel
 * when the channels table is empty.
 */
export function createDatabase(dbPath: string): Database.Database {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // With WAL, NORMAL only syncs at checkpoints: no corruption, at worst the last commit is lost on
  // a power cut, and no fsync per chat message, reaction or whiteboard stroke (FULL is the default).
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);

  const userCols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (!userCols.includes('display_name')) {
    db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');
  }
  if (!userCols.includes('avatar_url')) {
    db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT');
  }

  const msgCols = (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  if (!msgCols.includes('attachment_url')) {
    db.exec('ALTER TABLE messages ADD COLUMN attachment_url TEXT');
  }

  // Size of chat videos (ffprobe on first /meta): NULL = not probed yet, 0 = unknown.
  const fileCols = (db.prepare('PRAGMA table_info(chat_files)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!fileCols.includes('video_width')) db.exec('ALTER TABLE chat_files ADD COLUMN video_width INTEGER');
  if (!fileCols.includes('video_height')) db.exec('ALTER TABLE chat_files ADD COLUMN video_height INTEGER');

  // Session per device (Android app): which client opened it and a readable label, to list and revoke them.
  const sessionCols = (db.prepare('PRAGMA table_info(auth_sessions)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!sessionCols.includes('client')) db.exec("ALTER TABLE auth_sessions ADD COLUMN client TEXT NOT NULL DEFAULT 'web'");
  if (!sessionCols.includes('label')) db.exec('ALTER TABLE auth_sessions ADD COLUMN label TEXT');

  // NSFW flag of text channels (2.8): existing channels stay safe-for-work.
  const channelCols = (db.prepare('PRAGMA table_info(channels)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!channelCols.includes('nsfw')) db.exec('ALTER TABLE channels ADD COLUMN nsfw INTEGER NOT NULL DEFAULT 0');

  const packCols = (db.prepare('PRAGMA table_info(sticker_packs)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!packCols.includes('personal')) db.exec('ALTER TABLE sticker_packs ADD COLUMN personal INTEGER NOT NULL DEFAULT 0');
  const stickerCols = (db.prepare('PRAGMA table_info(stickers)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!stickerCols.includes('name')) db.exec('ALTER TABLE stickers ADD COLUMN name TEXT');
  // Gallery order (2.9): older rows have no date and sort by rowid.
  if (!stickerCols.includes('created_at')) db.exec('ALTER TABLE stickers ADD COLUMN created_at INTEGER');
  // Soft delete (2.9): a deleted personal sticker leaves the gallery and the created packs but stays,
  // with its files, while someone still has it in favorites; it is purged when the last one goes.
  if (!stickerCols.includes('deleted_at')) db.exec('ALTER TABLE stickers ADD COLUMN deleted_at INTEGER');

  for (const [name, def] of [
    ['edited_at', 'INTEGER'],
    ['reply_to', 'INTEGER'],
    ['pinned_at', 'INTEGER'],
    ['pinned_by', 'INTEGER'],
  ] as const) {
    if (!msgCols.includes(name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${def}`);
  }
  // Deleting a message with an attachment checks whether another message still uses the file.
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_messages_attachment ON messages(attachment_url) WHERE attachment_url IS NOT NULL',
  );
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_pinned ON messages(channel_id, pinned_at) WHERE pinned_at IS NOT NULL');

  const itemCols = (db.prepare('PRAGMA table_info(saved_playlist_items)').all() as Array<{ name: string }>).map((c) => c.name);
  const addCol = (name: string, def: string) => {
    if (!itemCols.includes(name)) db.exec(`ALTER TABLE saved_playlist_items ADD COLUMN ${name} ${def}`);
  };
  addCol('status', "TEXT NOT NULL DEFAULT 'ok'");
  addCol('source_artist', 'TEXT');
  addCol('source_title', 'TEXT');
  addCol('source_duration_sec', 'INTEGER');

  const seed = db.transaction(() => {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM channels').get() as { n: number };
    if (n > 0) return;
    const insert = db.prepare('INSERT INTO channels (name, type, position, created_at) VALUES (?, ?, ?, ?)');
    const now = Date.now();
    insert.run('general', 'text', 0, now);
    insert.run('Sala Principal', 'voice', 0, now);
  });
  seed();

  db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(Date.now());

  return db;
}
