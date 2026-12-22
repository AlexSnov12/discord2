import { randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { ensureFolder, FileHttpError, isInside, resolveFilesDir } from './files.js';
import { sniffAudio, sniffImage, webpSize, type AudioInfo } from '../stickerMedia.js';
import { openZip, ZipError } from '../zip.js';
import { readCollections } from './stickerCollections.js';

const STICKER_ID_PATTERN = /^[a-f0-9-]{8,64}$/i;
const MAX_PACKS = 200;
export const MAX_FAVORITES = 500;
const MAX_ZIP_ENTRIES = 300;
const MAX_TEXT_BYTES = 2048;
export const MAX_TITLE_LENGTH = 40;
export const STICKERS_DIR = 'stickers';
const RECONCILE_TTL_MS = 5_000;
const SWEEP_INTERVAL_MS = 10 * 60_000;

// eslint-disable-next-line no-control-regex
const stripControl = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

export function cleanText(raw: string | undefined, max: number): string {
  return stripControl((raw ?? '').split(/\r?\n/)[0] ?? '').slice(0, max);
}

function slug(name: string): string {
  const s = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return s || 'paquete';
}

const soundFileName = (stickerId: string, ext: string) => `${stickerId}.sound.${ext}`;

const naturalCompare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export interface StickerInfo {
  id: string;
  name: string | null;
  animated: boolean;
  hasSound: boolean;
  soundMs: number | null;
}

export interface PackInfo {
  id: string;
  name: string;
  author: string | null;
  userId: number | null;
  username: string | null;
  createdAt: number;
  stickers: StickerInfo[];
}

export const PERSONAL_DIR = 'personales';
const PERSONAL_SIZE = 512;

interface StickerFileRow {
  mimeType: string;
  packDir: string;
  id: string;
  fileName: string;
}

export function stickerExists(db: DB, id: string): boolean {
  return STICKER_ID_PATTERN.test(id) && db.prepare('SELECT 1 FROM stickers WHERE id = ?').get(id) !== undefined;
}

/** Sticker packs: authenticated import (zip), listing, serving and deletion. */
export function registerStickerRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  const filesRoot = resolveFilesDir(config);
  mkdirSync(filesRoot, { recursive: true });
  const realRoot = () => realpathSync(filesRoot);

  const countPacks = db.prepare('SELECT COUNT(*) AS n FROM sticker_packs WHERE personal = 0');
  const insertPack = db.prepare(
    'INSERT INTO sticker_packs (id, name, author, dir, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertSticker = db.prepare(
    'INSERT INTO stickers (id, pack_id, position, file_name, mime_type, size, animated, sound_file, sound_mime, sound_size, sound_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const listPacks = db.prepare(`
    SELECT p.id, p.name, p.author, p.user_id AS userId, u.username, p.created_at AS createdAt
    FROM sticker_packs p LEFT JOIN users u ON u.id = p.user_id
    WHERE p.personal = 0
    ORDER BY p.created_at, p.id
  `);
  const listStickers = db.prepare(
    'SELECT s.id, s.name, s.pack_id AS packId, s.animated, s.sound_file IS NOT NULL AS hasSound, s.sound_ms AS soundMs FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE p.personal = 0 ORDER BY s.pack_id, s.position',
  );
  const setSound = db.prepare(
    'UPDATE stickers SET sound_file = ?, sound_mime = ?, sound_size = ?, sound_ms = ? WHERE id = ?',
  );
  const findSticker = db.prepare(`
    SELECT s.id, s.sound_file AS soundFile, s.sound_mime AS soundMime, p.dir AS packDir, p.user_id AS packOwner,
      s.deleted_at IS NOT NULL AS deleted
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE s.id = ?
  `);
  const stickerInfo = db.prepare(
    'SELECT id, animated, sound_file IS NOT NULL AS hasSound, sound_ms AS soundMs FROM stickers WHERE id = ?',
  );
  const getPack = db.prepare('SELECT id, dir, user_id AS userId, personal FROM sticker_packs WHERE id = ?');
  const deletePack = db.prepare('DELETE FROM sticker_packs WHERE id = ?');
  const findImage = db.prepare(`
    SELECT s.id, s.file_name AS fileName, s.mime_type AS mimeType, p.dir AS packDir
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE s.id = ?
  `);

  const listFavorites = db.prepare('SELECT sticker_id AS id FROM sticker_favorites WHERE user_id = ? ORDER BY created_at, rowid');
  const favoriteInfos = db.prepare(`
    SELECT s.id, s.name, s.animated, s.sound_file IS NOT NULL AS hasSound, s.sound_ms AS soundMs, p.name AS packName, p.personal
    FROM sticker_favorites f JOIN stickers s ON s.id = f.sticker_id JOIN sticker_packs p ON p.id = s.pack_id
    WHERE f.user_id = ? ORDER BY f.created_at, f.rowid
  `);
  const listMine = db.prepare(`
    SELECT s.id, s.name, s.animated, s.sound_file IS NOT NULL AS hasSound, s.sound_ms AS soundMs
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id
    WHERE p.personal = 1 AND p.user_id = ? AND s.deleted_at IS NULL ORDER BY s.position, s.rowid
  `);
  const findPersonalPack = db.prepare('SELECT id, dir FROM sticker_packs WHERE personal = 1 AND user_id = ?');
  const insertPersonalPack = db.prepare(
    "INSERT INTO sticker_packs (id, name, author, dir, user_id, created_at, personal) VALUES (?, 'Mis stickers', NULL, ?, ?, ?, 1)",
  );
  const countMine = db.prepare('SELECT COUNT(*) AS n FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE p.personal = 1 AND p.user_id = ? AND s.deleted_at IS NULL');
  const nextPosition = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM stickers WHERE pack_id = ?');
  const renameSticker = db.prepare('UPDATE stickers SET name = ? WHERE id = ?');
  const findPersonal = db.prepare(`
    SELECT s.id, s.file_name AS fileName, s.sound_file AS soundFile, p.dir AS packDir, p.user_id AS owner
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id WHERE s.id = ? AND p.personal = 1 AND s.deleted_at IS NULL
  `);
  const setCreatedAt = db.prepare('UPDATE stickers SET created_at = ? WHERE id = ?');
  const countStickerFavorites = db.prepare('SELECT COUNT(*) AS n FROM sticker_favorites WHERE sticker_id = ?');
  const markDeleted = db.prepare('UPDATE stickers SET deleted_at = ? WHERE id = ?');
  const isDeleted = db.prepare('SELECT 1 FROM stickers WHERE id = ? AND deleted_at IS NOT NULL');
  const dropFromCollections = db.prepare('DELETE FROM sticker_collection_items WHERE sticker_id = ?');
  const dropCover = db.prepare('UPDATE sticker_collections SET cover_id = NULL WHERE cover_id = ?');
  const orphanDeleted = db.prepare(`
    SELECT s.id, s.file_name AS fileName, s.sound_file AS soundFile, p.dir AS packDir
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id
    WHERE s.deleted_at IS NOT NULL AND (? IS NULL OR s.id = ?)
      AND NOT EXISTS (SELECT 1 FROM sticker_favorites f WHERE f.sticker_id = s.id)
  `);
  const countFavorites = db.prepare('SELECT COUNT(*) AS n FROM sticker_favorites WHERE user_id = ?');
  const hasFavorite = db.prepare('SELECT 1 FROM sticker_favorites WHERE user_id = ? AND sticker_id = ?');
  const addFavorite = db.prepare('INSERT OR IGNORE INTO sticker_favorites (user_id, sticker_id, created_at) VALUES (?, ?, ?)');
  const removeFavorite = db.prepare('DELETE FROM sticker_favorites WHERE user_id = ? AND sticker_id = ?');

  const allStickerFiles = db.prepare(
    'SELECT s.id, s.pack_id AS packId, s.file_name AS fileName, s.sound_file AS soundFile, p.dir AS packDir FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id',
  );
  const deleteStickerRow = db.prepare('DELETE FROM stickers WHERE id = ?');
  const clearSound = db.prepare('UPDATE stickers SET sound_file = NULL, sound_mime = NULL, sound_size = NULL, sound_ms = NULL WHERE id = ?');
  const countPackStickers = db.prepare('SELECT COUNT(*) AS n FROM stickers WHERE pack_id = ?');

  /**
   * Keeps the index coherent with the disk: stickers whose image was deleted by hand are removed
   * (favorites cascade), missing sounds are cleared and packs left without stickers are dropped.
   * Read-only on disk (one readdir per pack, no per-file stat) and throttled by a short TTL.
   * If the stickers folder itself is unreadable (e.g. an unmounted volume) nothing is touched.
   */
  let lastReconcile = 0;
  const reconcile = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastReconcile < RECONCILE_TTL_MS) return;
    lastReconcile = now;
    let stickersRoot: string;
    try {
      stickersRoot = join(realRoot(), STICKERS_DIR);
      readdirSync(stickersRoot);
    } catch {
      return;
    }
    const listings = new Map<string, Set<string> | null>();
    const listing = (packDir: string): Set<string> | null => {
      if (listings.has(packDir)) return listings.get(packDir)!;
      let names: Set<string> | null = null;
      try {
        const dir = resolve(stickersRoot, packDir);
        if (isInside(stickersRoot, dir) && dir !== stickersRoot) names = new Set(readdirSync(dir));
      } catch (err) {
        // Only a vanished pack folder means "everything is gone"; anything else (EACCES...) is skipped.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') names = new Set();
        else names = null;
      }
      listings.set(packDir, names);
      return names;
    };
    const touched = new Set<string>();
    const rows = allStickerFiles.all() as Array<{ id: string; packId: string; fileName: string; soundFile: string | null; packDir: string }>;
    db.transaction(() => {
      for (const r of rows) {
        const names = listing(r.packDir);
        if (!names) continue;
        if (!names.has(r.fileName)) {
          deleteStickerRow.run(r.id);
          touched.add(r.packId);
        } else if (r.soundFile && !names.has(r.soundFile)) {
          clearSound.run(r.id);
        }
      }
      for (const packId of touched) {
        if ((countPackStickers.get(packId) as { n: number }).n === 0) deletePack.run(packId);
      }
    })();
  };
  /** Files of a sticker whose row is gone; missing files are fine. */
  const removeStickerFiles = (packDir: string, files: Array<string | null>) => {
    for (const f of files) {
      if (!f) continue;
      try {
        rmSync(join(realRoot(), STICKERS_DIR, packDir, f), { force: true });
      } catch {
        /* already gone */
      }
    }
  };

  /** Purges deleted stickers nobody keeps in favorites any more (one id, or all of them). */
  const purgeDeleted = (id: string | null = null): void => {
    const rows = orphanDeleted.all(id, id) as Array<{ id: string; fileName: string; soundFile: string | null; packDir: string }>;
    if (rows.length === 0) return;
    db.transaction(() => {
      for (const r of rows) deleteStickerRow.run(r.id);
    })();
    for (const r of rows) removeStickerFiles(r.packDir, [r.fileName, r.soundFile]);
  };

  reconcile(true);
  purgeDeleted(); // e.g. favorites gone with a deleted user
  const sweep = setInterval(() => {
    reconcile(true);
    purgeDeleted();
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
  app.addHook('onClose', async () => clearInterval(sweep));

  const packInfos = (): PackInfo[] => {
    reconcile();
    const rows = listPacks.all() as Omit<PackInfo, 'stickers'>[];
    const byPack = new Map<string, StickerInfo[]>();
    for (const s of listStickers.all() as Array<{ id: string; name: string | null; packId: string; animated: number; hasSound: number; soundMs: number | null }>) {
      const list = byPack.get(s.packId) ?? [];
      list.push({ id: s.id, name: s.name, animated: s.animated === 1, hasSound: s.hasSound === 1, soundMs: s.soundMs });
      byPack.set(s.packId, list);
    }
    return rows.map((p) => ({ ...p, stickers: byPack.get(p.id) ?? [] }));
  };

  /** Validates a sound by its bytes, size and duration. Throws FileHttpError(400) otherwise. */
  const checkSound = (data: Buffer, label: string): AudioInfo => {
    if (data.length === 0) throw new FileHttpError(400, `"${label}" is empty`);
    if (data.length > config.stickerMaxSoundBytes) {
      throw new FileHttpError(400, `"${label}" is too large (max ${config.stickerMaxSoundBytes} bytes)`);
    }
    const info = sniffAudio(data);
    if (!info) throw new FileHttpError(400, `"${label}" is not a valid MP3, OGG/Opus or M4A sound`);
    if (info.durationMs > config.stickerMaxSoundSec * 1000) {
      throw new FileHttpError(400, `"${label}" is longer than ${config.stickerMaxSoundSec} s`);
    }
    return info;
  };

  /** Validates and stores a zip as a new pack. Throws FileHttpError(400) on anything suspicious. */
  const importPack = (zip: Buffer, fallbackName: string, userId: number): PackInfo => {
    if ((countPacks.get() as { n: number }).n >= MAX_PACKS) {
      throw new FileHttpError(409, 'The sticker pack limit has been reached');
    }
    let entries;
    try {
      entries = openZip(zip, { maxEntries: MAX_ZIP_ENTRIES });
    } catch (err) {
      if (err instanceof ZipError) throw new FileHttpError(400, err.message);
      throw err;
    }

    const images: Array<{ base: string; data: Buffer; info: NonNullable<ReturnType<typeof sniffImage>> }> = [];
    const sounds = new Map<string, { data: Buffer; info: AudioInfo }>();
    let title = '';
    let author = '';
    try {
      for (const entry of entries) {
        const lower = entry.base.toLowerCase();
        if (entry.name.startsWith('__MACOSX/') || entry.base.startsWith('.')) continue;
        if (lower === 'title.txt') title = cleanText(entry.read(MAX_TEXT_BYTES).toString('utf8'), MAX_TITLE_LENGTH);
        else if (lower === 'author.txt') author = cleanText(entry.read(MAX_TEXT_BYTES).toString('utf8'), MAX_TITLE_LENGTH);
        else if (/\.(webp|png)$/.test(lower) && !lower.startsWith('tray')) {
          if (images.length >= config.stickerMaxCount) {
            throw new FileHttpError(400, `A pack can have at most ${config.stickerMaxCount} stickers`);
          }
          const data = entry.read(config.stickerMaxImageBytes);
          const info = sniffImage(data);
          if (!info) throw new FileHttpError(400, `"${entry.base}" is not a valid WebP or PNG image`);
          images.push({ base: entry.base, data, info });
        } else if (/\.(mp3|ogg|opus|m4a)$/.test(lower)) {
          const stem = lower.replace(/\.[^.]+$/, '');
          if (sounds.has(stem)) throw new FileHttpError(400, `Two sounds share the name "${stem}"`);
          const data = entry.read(config.stickerMaxSoundBytes);
          sounds.set(stem, { data, info: checkSound(data, entry.base) });
        }
      }
    } catch (err) {
      if (err instanceof ZipError) throw new FileHttpError(400, err.message);
      throw err;
    }
    if (images.length === 0) throw new FileHttpError(400, 'The archive contains no WebP or PNG stickers');
    images.sort((a, b) => naturalCompare(a.base, b.base));

    const name = title || cleanText(fallbackName.replace(/\.(wastickers|zip)$/i, ''), MAX_TITLE_LENGTH) || 'Paquete';
    const packId = randomUUID();
    const dirName = `${slug(name)}-${packId.slice(0, 8)}`;
    const root = realRoot();
    const dir = ensureFolder(root, [STICKERS_DIR, dirName]);
    try {
      const rows = images.map((img, i) => {
        const id = randomUUID();
        const fileName = `${id}.${img.info.ext}`;
        writeFileSync(join(dir, fileName), img.data, { flag: 'wx', mode: 0o640 });
        const sound = sounds.get(img.base.toLowerCase().replace(/\.[^.]+$/, ''));
        let soundFile: string | null = null;
        if (sound) {
          soundFile = soundFileName(id, sound.info.ext);
          writeFileSync(join(dir, soundFile), sound.data, { flag: 'wx', mode: 0o640 });
        }
        return { id, fileName, img, position: i, sound, soundFile };
      });
      db.transaction(() => {
        insertPack.run(packId, name, author || null, dirName, userId, Date.now());
        for (const r of rows) {
          insertSticker.run(r.id, packId, r.position, r.fileName, r.img.info.mime, r.img.data.length, r.img.info.animated ? 1 : 0, r.soundFile, r.sound?.info.mime ?? null, r.sound?.data.length ?? null, r.sound?.info.durationMs ?? null);
        }
      })();
    } catch (err) {
      rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    return packInfos().find((p) => p.id === packId)!;
  };

  app.register(async (scope) => {
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: config.stickerMaxZipBytes },
      (_req, body, done) => done(null, body),
    );

    scope.post<{ Querystring: { name?: string } }>(
      '/api/stickers/packs',
      {
        preHandler: auth,
        schema: { querystring: { type: 'object', properties: { name: { type: 'string', maxLength: 255 } } } },
      },
      async (request, reply) => {
        try {
          const body = request.body;
          if (!Buffer.isBuffer(body) || body.length === 0) {
            throw new FileHttpError(415, 'Send the .wastickers or .zip file as a raw request body');
          }
          const pack = importPack(body, request.query.name ?? '', request.user!.id);
          return reply.code(201).send({ pack });
        } catch (err) {
          if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
          request.log.error({ err }, 'sticker import failed');
          return reply.code(500).send({ error: 'Import failed' });
        }
      },
    );
  });

  /** Pack owner or admin may manage a sticker's sound. */
  const loadManageable = (id: string, user: { id: number; role: string }) => {
    const row = STICKER_ID_PATTERN.test(id)
      ? (findSticker.get(id) as
          | { id: string; soundFile: string | null; soundMime: string | null; packDir: string; packOwner: number | null; deleted: number }
          | undefined)
      : undefined;
    if (!row || row.deleted === 1) throw new FileHttpError(404, 'Sticker not found');
    if (user.role !== 'admin' && row.packOwner !== user.id) {
      throw new FileHttpError(403, 'Only the person who imported the pack or an admin can change its sounds');
    }
    return row;
  };

  const removeSoundFile = (packDir: string, soundFile: string | null) => {
    if (!soundFile) return;
    try {
      rmSync(join(realRoot(), STICKERS_DIR, packDir, soundFile), { force: true });
    } catch {
      /* already gone */
    }
  };

  app.register(async (scope) => {
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: config.stickerMaxSoundBytes },
      (_req, body, done) => done(null, body),
    );

    scope.put<{ Params: { id: string } }>(
      '/api/stickers/:id/sound',
      { preHandler: auth, bodyLimit: config.stickerMaxSoundBytes },
      async (request, reply) => {
        try {
          const row = loadManageable(request.params.id, request.user!);
          const body = request.body;
          if (!Buffer.isBuffer(body)) throw new FileHttpError(415, 'Send the sound as a raw request body');
          const info = checkSound(body, 'sound');
          const file = soundFileName(row.id, info.ext);
          const dir = ensureFolder(realRoot(), [STICKERS_DIR, row.packDir]);
          const tmp = join(dir, `${file}.part`);
          writeFileSync(tmp, body, { flag: 'w', mode: 0o640 });
          renameSync(tmp, join(dir, file));
          if (row.soundFile && row.soundFile !== file) removeSoundFile(row.packDir, row.soundFile);
          setSound.run(file, info.mime, body.length, info.durationMs, row.id);
          return { ok: true, soundMs: info.durationMs };
        } catch (err) {
          if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
          request.log.error({ err }, 'sticker sound upload failed');
          return reply.code(500).send({ error: 'Upload failed' });
        }
      },
    );
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/:id/sound', { preHandler: auth }, async (request, reply) => {
    try {
      const row = loadManageable(request.params.id, request.user!);
      setSound.run(null, null, null, null, row.id);
      removeSoundFile(row.packDir, row.soundFile);
      return { ok: true };
    } catch (err) {
      if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/stickers/:id/sound', { preHandler: auth }, async (request, reply) => {
    const row = STICKER_ID_PATTERN.test(request.params.id)
      ? (findSticker.get(request.params.id) as { id: string; soundFile: string | null; soundMime: string | null; packDir: string } | undefined)
      : undefined;
    const path = row?.soundFile ? resolveStored(row.packDir, row.soundFile) : null;
    if (row?.soundFile && !path) reconcile(true);
    if (!row || !path || !row.soundMime) return reply.code(404).send({ error: 'Sound not found' });
    const soundTag = `"${row.id}-${row.soundFile}"`;
    if (request.headers['if-none-match'] === soundTag) return reply.code(304).header('etag', soundTag).header('cache-control', 'private, no-cache').send();
    return reply
      .header('content-type', row.soundMime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('etag', `"${row.id}-${row.soundFile}"`)
      .header('cache-control', 'private, no-cache')
      .send(createReadStream(path));
  });

  // ---- Personal stickers: one private "Mis stickers" pack per user (image already 512x512 WebP) ----
  const lastCreate = new Map<number, number>();
  const personalOwned = (id: string, user: { id: number; role: string }) => {
    const row = STICKER_ID_PATTERN.test(id)
      ? (findPersonal.get(id) as { id: string; fileName: string; soundFile: string | null; packDir: string; owner: number | null } | undefined)
      : undefined;
    if (!row) throw new FileHttpError(404, 'Sticker not found');
    if (user.role !== 'admin' && row.owner !== user.id) throw new FileHttpError(403, 'Only the owner or an admin can change this sticker');
    return row;
  };

  app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: config.stickerMaxImageBytes }, (_req, body, done) => done(null, body));
    scope.post<{ Querystring: { name?: string } }>(
      '/api/stickers/personal',
      {
        preHandler: auth,
        bodyLimit: config.stickerMaxImageBytes,
        schema: { querystring: { type: 'object', properties: { name: { type: 'string', maxLength: 255 } } } },
      },
      async (request, reply) => {
        try {
          const user = request.user!;
          const body = request.body;
          if (!Buffer.isBuffer(body) || body.length === 0) throw new FileHttpError(415, 'Send the WebP image as a raw request body');
          const info = sniffImage(body);
          const size = info?.ext === 'webp' ? webpSize(body) : null;
          if (!info || info.ext !== 'webp' || !size) throw new FileHttpError(400, 'The image must be a valid WebP');
          // Animated WebP (e.g. WhatsApp stickers) is stored as uploaded, within the same size and
          // byte limits; the client sends it untouched because its canvas path keeps one frame.
          if (size.width > PERSONAL_SIZE || size.height > PERSONAL_SIZE) {
            throw new FileHttpError(400, `The image must be at most ${PERSONAL_SIZE}x${PERSONAL_SIZE}`);
          }
          const now = Date.now();
          const wait = (lastCreate.get(user.id) ?? 0) + config.stickerPersonalCooldownMs - now;
          if (wait > 0) {
            return reply.code(429).header('retry-after', String(Math.ceil(wait / 1000))).send({ error: 'Wait a moment before creating another sticker' });
          }
          if ((countMine.get(user.id) as { n: number }).n >= config.stickerPersonalMax) {
            throw new FileHttpError(409, `You can have at most ${config.stickerPersonalMax} personal stickers`);
          }
          lastCreate.set(user.id, now);
          const name = cleanText(request.query.name, MAX_TITLE_LENGTH) || 'Sticker';
          const root = realRoot();
          let pack = findPersonalPack.get(user.id) as { id: string; dir: string } | undefined;
          if (!pack) {
            const id = randomUUID();
            pack = { id, dir: `${PERSONAL_DIR}/${slug(user.username)}-${user.id}` };
            insertPersonalPack.run(id, pack.dir, user.id, now);
          }
          const dir = ensureFolder(root, [STICKERS_DIR, PERSONAL_DIR, pack.dir.slice(PERSONAL_DIR.length + 1)]);
          const id = randomUUID();
          const fileName = `${id}.webp`;
          writeFileSync(join(dir, fileName), body, { flag: 'wx', mode: 0o640 });
          try {
            insertSticker.run(id, pack.id, (nextPosition.get(pack.id) as { n: number }).n, fileName, 'image/webp', body.length, info.animated ? 1 : 0, null, null, null, null);
            renameSticker.run(name, id);
            setCreatedAt.run(now, id);
          } catch (err) {
            rmSync(join(dir, fileName), { force: true });
            throw err;
          }
          return reply.code(201).send({ sticker: { id, name, animated: info.animated, hasSound: false, soundMs: null } });
        } catch (err) {
          if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
          request.log.error({ err }, 'personal sticker creation failed');
          return reply.code(500).send({ error: 'Creation failed' });
        }
      },
    );
  });

  app.patch<{ Params: { id: string }; Body: { name?: unknown } }>(
    '/api/stickers/:id',
    { preHandler: auth, schema: { body: { type: 'object', properties: { name: { type: 'string', maxLength: 255 } }, required: ['name'] } } },
    async (request, reply) => {
      try {
        const row = personalOwned(request.params.id, request.user!);
        const name = cleanText(request.body.name as string, MAX_TITLE_LENGTH);
        if (!name) throw new FileHttpError(400, 'The name cannot be empty');
        renameSticker.run(name, row.id);
        return { ok: true, name };
      } catch (err) {
        if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/stickers/:id', { preHandler: auth }, async (request, reply) => {
    try {
      const row = personalOwned(request.params.id, request.user!);
      // It leaves the gallery, the personal pack and every created pack now. Whoever already has it
      // in favorites keeps it (image and sound included) until they unstar it: only then is it purged.
      const soft = db.transaction(() => {
        removeFavorite.run(request.user!.id, row.id); // the person deleting it does not keep it
        dropFromCollections.run(row.id);
        dropCover.run(row.id);
        if ((countStickerFavorites.get(row.id) as { n: number }).n > 0) {
          markDeleted.run(Date.now(), row.id);
          return true;
        }
        deleteStickerRow.run(row.id);
        return false;
      })();
      if (!soft) removeStickerFiles(row.packDir, [row.fileName, row.soundFile]);
      return { ok: true, kept: soft };
    } catch (err) {
      if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
  });

  // Favorites are per user: every query is scoped to request.user.
  app.get('/api/stickers/favorites', { preHandler: auth }, async (request) => {
    const rows = favoriteInfos.all(request.user!.id) as Array<{
      id: string; name: string | null; animated: number; hasSound: number; soundMs: number | null; packName: string; personal: number;
    }>;
    return {
      ids: rows.map((r) => r.id),
      stickers: rows.map((r) => ({
        id: r.id, name: r.name, animated: r.animated === 1, hasSound: r.hasSound === 1, soundMs: r.soundMs,
        packName: r.personal === 1 ? 'Personal' : r.packName,
      })),
    };
  });

  app.put<{ Params: { id: string } }>('/api/stickers/:id/favorite', { preHandler: auth }, async (request, reply) => {
    const userId = request.user!.id;
    // A deleted sticker stays for whoever already had it, but nobody new can star it.
    if (!stickerExists(db, request.params.id) || isDeleted.get(request.params.id)) return reply.code(404).send({ error: 'Sticker not found' });
    if (!hasFavorite.get(userId, request.params.id)) {
      if ((countFavorites.get(userId) as { n: number }).n >= MAX_FAVORITES) {
        return reply.code(409).send({ error: `Favorites limit reached (${MAX_FAVORITES})` });
      }
      addFavorite.run(userId, request.params.id, Date.now());
    }
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/:id/favorite', { preHandler: auth }, async (request, reply) => {
    removeFavorite.run(request.user!.id, request.params.id);
    purgeDeleted(request.params.id);
    return reply.code(204).send();
  });

  app.get('/api/stickers', { preHandler: auth }, async (request) => ({
    packs: packInfos(),
    bar: readCollections(db, request.user!.id, true),
    personal: (listMine.all(request.user!.id) as Array<{ id: string; name: string | null; animated: number; hasSound: number; soundMs: number | null }>).map(
      (r) => ({ id: r.id, name: r.name, animated: r.animated === 1, hasSound: r.hasSound === 1, soundMs: r.soundMs }),
    ),
  }));

  // What a chat message needs to know about any sticker (including someone else's personal one)
  // without downloading its sound: whether it has one, and how long it lasts.
  app.get<{ Params: { id: string } }>('/api/stickers/:id', { preHandler: auth }, async (request, reply) => {
    const row = STICKER_ID_PATTERN.test(request.params.id)
      ? (stickerInfo.get(request.params.id) as { id: string; animated: number; hasSound: number; soundMs: number | null } | undefined)
      : undefined;
    if (!row) return reply.code(404).send({ error: 'Sticker not found' });
    return { sticker: { id: row.id, animated: row.animated === 1, hasSound: row.hasSound === 1, soundMs: row.soundMs } };
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/packs/:id', { preHandler: auth }, async (request, reply) => {
    const pack = STICKER_ID_PATTERN.test(request.params.id)
      ? (getPack.get(request.params.id) as { id: string; dir: string; userId: number | null } | undefined)
      : undefined;
    if (!pack || (pack as { personal?: number }).personal === 1) return reply.code(404).send({ error: 'Pack not found' });
    if (request.user!.role !== 'admin' && pack.userId !== request.user!.id) {
      return reply.code(403).send({ error: 'Only the person who imported it or an admin can delete this pack' });
    }
    deletePack.run(pack.id);
    try {
      const root = realRoot();
      const target = resolve(root, STICKERS_DIR, pack.dir);
      if (isInside(join(root, STICKERS_DIR), target) && target !== join(root, STICKERS_DIR)) {
        rmSync(target, { recursive: true, force: true });
      }
    } catch {
      /* files already gone */
    }
    return { ok: true };
  });

  /** Resolves a stored sticker file to a real path that is guaranteed to be inside the files root. */
  const resolveStored = (packDir: string, fileName: string): string | null => {
    try {
      const root = realRoot();
      const real = realpathSync(resolve(root, STICKERS_DIR, packDir, fileName));
      if (!isInside(root, real) || !statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  app.get<{ Params: { id: string } }>('/api/stickers/:id/image', { preHandler: auth }, async (request, reply) => {
    const row = STICKER_ID_PATTERN.test(request.params.id)
      ? (findImage.get(request.params.id) as StickerFileRow | undefined)
      : undefined;
    const path = row ? resolveStored(row.packDir, row.fileName) : null;
    if (row && !path) reconcile(true);
    if (!row || !path) return reply.code(404).send({ error: 'Sticker not found' });
    // A sticker's image never changes (new image = new id), so the browser keeps it for an hour
    // without asking again: opening the picker does not re-check dozens of images. After that
    // it revalidates with a cheap 304, so a deleted sticker stops showing within the hour.
    const etag = `"${row.id}"`;
    const cache = 'private, max-age=3600, stale-while-revalidate=86400';
    if (request.headers['if-none-match'] === etag) return reply.code(304).header('etag', etag).header('cache-control', cache).send();
    return reply
      .header('content-type', row.mimeType)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('etag', etag)
      .header('cache-control', cache)
      .send(createReadStream(path));
  });
}

