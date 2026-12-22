import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { cleanText, MAX_TITLE_LENGTH, type StickerInfo } from './stickers.js';

const ID_PATTERN = /^[a-f0-9-]{8,64}$/i;
export const MAX_BAR_COLLECTIONS = 30;

export interface CollectionInfo {
  id: string;
  name: string;
  userId: number | null;
  username: string | null;
  /** The chosen cover, else the first sticker; null when the pack is empty. */
  coverId: string | null;
  createdAt: number;
  inBar: boolean;
  stickers: StickerInfo[];
}

export interface GalleryAuthor {
  userId: number;
  username: string;
  stickers: StickerInfo[];
}

type StickerRow = { id: string; name: string | null; animated: number; hasSound: number; soundMs: number | null };
const toInfo = (r: StickerRow): StickerInfo => ({
  id: r.id, name: r.name, animated: r.animated === 1, hasSound: r.hasSound === 1, soundMs: r.soundMs,
});

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reads created packs (all, or one user's bar) with their stickers, in order. */
export function readCollections(db: DB, userId: number, onlyBar = false): CollectionInfo[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.name, c.user_id AS userId, u.username, c.cover_id AS coverId, c.created_at AS createdAt,
              b.user_id IS NOT NULL AS inBar
       FROM sticker_collections c
       LEFT JOIN users u ON u.id = c.user_id
       LEFT JOIN sticker_bar_collections b ON b.collection_id = c.id AND b.user_id = ?
       ${onlyBar ? 'WHERE b.user_id IS NOT NULL ORDER BY b.position, c.created_at' : 'ORDER BY c.created_at, c.id'}`,
    )
    .all(userId) as Array<Omit<CollectionInfo, 'inBar' | 'stickers'> & { inBar: number }>;
  if (rows.length === 0) return [];
  const items = db
    .prepare(
      `SELECT i.collection_id AS collectionId, s.id, s.name, s.animated, s.sound_file IS NOT NULL AS hasSound, s.sound_ms AS soundMs
       FROM sticker_collection_items i JOIN stickers s ON s.id = i.sticker_id
       WHERE s.deleted_at IS NULL ORDER BY i.collection_id, i.position`,
    )
    .all() as Array<StickerRow & { collectionId: string }>;
  const byCollection = new Map<string, StickerInfo[]>();
  for (const it of items) {
    const list = byCollection.get(it.collectionId) ?? [];
    list.push(toInfo(it));
    byCollection.set(it.collectionId, list);
  }
  return rows.map((r) => {
    const stickers = byCollection.get(r.id) ?? [];
    const coverId = r.coverId && stickers.some((s) => s.id === r.coverId) ? r.coverId : (stickers[0]?.id ?? null);
    return { ...r, coverId, inBar: r.inBar === 1, stickers };
  });
}

/** The "Stickers" activity: public gallery by author, created packs and each person's bar. */
export function registerStickerCollectionRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);

  const galleryRows = db.prepare(`
    SELECT p.user_id AS userId, u.username, s.id, s.name, s.animated, s.sound_file IS NOT NULL AS hasSound, s.sound_ms AS soundMs
    FROM stickers s JOIN sticker_packs p ON p.id = s.pack_id JOIN users u ON u.id = p.user_id
    WHERE p.personal = 1 AND s.deleted_at IS NULL
    ORDER BY u.username COLLATE NOCASE, u.id, COALESCE(s.created_at, 0), s.rowid
  `);
  const getCollection = db.prepare('SELECT id, user_id AS userId FROM sticker_collections WHERE id = ?');
  const countOwn = db.prepare('SELECT COUNT(*) AS n FROM sticker_collections WHERE user_id = ?');
  const insertCollection = db.prepare(
    'INSERT INTO sticker_collections (id, name, user_id, cover_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const updateName = db.prepare('UPDATE sticker_collections SET name = ?, updated_at = ? WHERE id = ?');
  const updateCover = db.prepare('UPDATE sticker_collections SET cover_id = ?, updated_at = ? WHERE id = ?');
  const clearItems = db.prepare('DELETE FROM sticker_collection_items WHERE collection_id = ?');
  const insertItem = db.prepare('INSERT INTO sticker_collection_items (collection_id, sticker_id, position) VALUES (?, ?, ?)');
  const liveSticker = db.prepare('SELECT 1 FROM stickers WHERE id = ? AND deleted_at IS NULL');
  const deleteCollection = db.prepare('DELETE FROM sticker_collections WHERE id = ?');
  const countBar = db.prepare('SELECT COUNT(*) AS n FROM sticker_bar_collections WHERE user_id = ?');
  const inBar = db.prepare('SELECT 1 FROM sticker_bar_collections WHERE user_id = ? AND collection_id = ?');
  const addBar = db.prepare(
    'INSERT INTO sticker_bar_collections (user_id, collection_id, position) VALUES (?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM sticker_bar_collections WHERE user_id = ?))',
  );
  const removeBar = db.prepare('DELETE FROM sticker_bar_collections WHERE user_id = ? AND collection_id = ?');

  const send = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    throw err;
  };

  const cleanName = (raw: unknown): string => {
    const name = cleanText(typeof raw === 'string' ? raw : '', MAX_TITLE_LENGTH);
    if (!name) throw new HttpError(400, 'The pack needs a name');
    return name;
  };

  /** Unique, existing, not deleted sticker ids, within the size limit. */
  const cleanIds = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) throw new HttpError(400, 'stickerIds must be a list');
    const ids = [...new Set(raw.filter((x): x is string => typeof x === 'string'))];
    if (ids.length > config.stickerCollectionSizeMax) {
      throw new HttpError(409, `A pack can have at most ${config.stickerCollectionSizeMax} stickers`);
    }
    for (const id of ids) {
      if (!ID_PATTERN.test(id) || !liveSticker.get(id)) throw new HttpError(400, 'Unknown sticker in the list');
    }
    return ids;
  };

  const writeItems = (id: string, ids: string[]) => {
    clearItems.run(id);
    ids.forEach((sid, i) => insertItem.run(id, sid, i));
  };

  const owned = (id: string, user: { id: number; role: string }) => {
    const row = ID_PATTERN.test(id) ? (getCollection.get(id) as { id: string; userId: number | null } | undefined) : undefined;
    if (!row) throw new HttpError(404, 'Pack not found');
    if (user.role !== 'admin' && row.userId !== user.id) throw new HttpError(403, 'Only its author or an admin can change this pack');
    return row;
  };

  const one = (id: string, userId: number) => readCollections(db, userId).find((c) => c.id === id)!;

  app.get('/api/stickers/gallery', { preHandler: auth }, async () => {
    const authors: GalleryAuthor[] = [];
    for (const r of galleryRows.all() as Array<StickerRow & { userId: number; username: string }>) {
      let last = authors[authors.length - 1];
      if (!last || last.userId !== r.userId) {
        last = { userId: r.userId, username: r.username, stickers: [] };
        authors.push(last);
      }
      last.stickers.push(toInfo(r));
    }
    return { authors };
  });

  // ?bar=1 → only the packs in my bar, in its order (what the sticker picker shows).
  app.get<{ Querystring: { bar?: string } }>('/api/stickers/collections', { preHandler: auth }, async (request) => ({
    collections: readCollections(db, request.user!.id, request.query.bar === '1'),
  }));

  app.post<{ Body: { name?: unknown; stickerIds?: unknown; coverId?: unknown } }>(
    '/api/stickers/collections',
    { preHandler: auth, schema: { body: { type: 'object', required: ['name', 'stickerIds'] } } },
    async (request, reply) => {
      try {
        const user = request.user!;
        const name = cleanName(request.body.name);
        const ids = cleanIds(request.body.stickerIds);
        if (ids.length === 0) throw new HttpError(400, 'Choose at least one sticker');
        if ((countOwn.get(user.id) as { n: number }).n >= config.stickerCollectionsMax) {
          throw new HttpError(409, `You can have at most ${config.stickerCollectionsMax} packs`);
        }
        const cover = typeof request.body.coverId === 'string' && ids.includes(request.body.coverId) ? request.body.coverId : null;
        const id = randomUUID();
        const now = Date.now();
        db.transaction(() => {
          insertCollection.run(id, name, user.id, cover, now, now);
          writeItems(id, ids);
        })();
        return reply.code(201).send({ collection: one(id, user.id) });
      } catch (err) {
        return send(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: { name?: unknown; stickerIds?: unknown; coverId?: unknown } }>(
    '/api/stickers/collections/:id',
    { preHandler: auth, schema: { body: { type: 'object' } } },
    async (request, reply) => {
      try {
        const user = request.user!;
        const row = owned(request.params.id, user);
        const body = request.body;
        const name = body.name !== undefined ? cleanName(body.name) : null;
        const ids = body.stickerIds !== undefined ? cleanIds(body.stickerIds) : null;
        const now = Date.now();
        db.transaction(() => {
          if (name) updateName.run(name, now, row.id);
          if (ids) writeItems(row.id, ids);
          if (body.coverId !== undefined) {
            const current = one(row.id, user.id).stickers.map((s) => s.id);
            const cover = typeof body.coverId === 'string' && current.includes(body.coverId) ? body.coverId : null;
            updateCover.run(cover, now, row.id);
          }
        })();
        return { collection: one(row.id, user.id) };
      } catch (err) {
        return send(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/stickers/collections/:id', { preHandler: auth }, async (request, reply) => {
    try {
      const row = owned(request.params.id, request.user!);
      deleteCollection.run(row.id); // items and bars cascade; the stickers stay
      return { ok: true };
    } catch (err) {
      return send(reply, err);
    }
  });

  app.put<{ Params: { id: string } }>('/api/stickers/collections/:id/bar', { preHandler: auth }, async (request, reply) => {
    const userId = request.user!.id;
    const id = request.params.id;
    if (!ID_PATTERN.test(id) || !getCollection.get(id)) return reply.code(404).send({ error: 'Pack not found' });
    if (!inBar.get(userId, id)) {
      if ((countBar.get(userId) as { n: number }).n >= MAX_BAR_COLLECTIONS) {
        return reply.code(409).send({ error: `Your bar can hold at most ${MAX_BAR_COLLECTIONS} packs` });
      }
      addBar.run(userId, id, userId);
    }
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>('/api/stickers/collections/:id/bar', { preHandler: auth }, async (request, reply) => {
    removeBar.run(request.user!.id, request.params.id);
    return reply.code(204).send();
  });
}
