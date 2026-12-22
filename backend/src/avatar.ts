import { createHash } from 'node:crypto';

const DATA_URI = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;

/**
 * Avatars are stored as data URIs, which are too big to broadcast with every
 * presence/chat message. Everything outside the profile endpoints refers to
 * them through this short, cacheable URL (the `v` hash busts caches on change).
 */
export function avatarRef(userId: number, dataUri: string | null | undefined): string | null {
  if (!dataUri) return null;
  const v = createHash('sha1').update(dataUri).digest('hex').slice(0, 10);
  return `/api/users/${userId}/avatar?v=${v}`;
}

export function decodeAvatar(dataUri: string | null | undefined): { mime: string; data: Buffer } | null {
  const match = dataUri ? DATA_URI.exec(dataUri) : null;
  const [, mime, payload] = match ?? [];
  if (!mime || !payload) return null;
  return { mime: mime === 'image/jpg' ? 'image/jpeg' : mime, data: Buffer.from(payload, 'base64') };
}

/** Decoded avatars kept in memory for /api/users/:id/avatar (browsers cache them for a year). */
const MAX_CACHED_IMAGES = 64;

interface AvatarDb {
  prepare(sql: string): { get(...params: unknown[]): unknown };
}

/**
 * Per-user cache of the avatar reference (`/api/users/<id>/avatar?v=<hash>`) and of the decoded
 * image, so the data URI (up to 180 KB) is not read from SQLite and hashed on every presence,
 * chat message or page of history. Invalidate it whenever the avatar changes
 * (`avatarCache(db).invalidate(id)`): the new hash is the new version, which also busts the
 * browsers' cache of the old image.
 */
export class AvatarCache {
  private readonly refs = new Map<number, string | null>();
  private readonly images = new Map<number, { mime: string; data: Buffer } | null>();
  private readonly select: { get(...params: unknown[]): unknown };

  constructor(db: AvatarDb) {
    this.select = db.prepare('SELECT avatar_url AS avatarUrl FROM users WHERE id = ?');
  }

  /** The stored data URI, straight from the database (profile editing needs it as is). */
  dataUri(userId: number): string | null {
    return (this.select.get(userId) as { avatarUrl: string | null } | undefined)?.avatarUrl ?? null;
  }

  ref(userId: number): string | null {
    const cached = this.refs.get(userId);
    if (cached !== undefined) return cached;
    const ref = avatarRef(userId, this.dataUri(userId));
    this.refs.set(userId, ref);
    return ref;
  }

  image(userId: number): { mime: string; data: Buffer } | null {
    if (this.images.has(userId)) {
      const hit = this.images.get(userId)!;
      // Most recently used last, so the oldest is evicted first.
      this.images.delete(userId);
      this.images.set(userId, hit);
      return hit;
    }
    const image = decodeAvatar(this.dataUri(userId));
    this.images.set(userId, image);
    if (this.images.size > MAX_CACHED_IMAGES) this.images.delete(this.images.keys().next().value!);
    return image;
  }

  invalidate(userId: number): void {
    this.refs.delete(userId);
    this.images.delete(userId);
  }
}

const caches = new WeakMap<object, AvatarCache>();

/** The avatar cache of this database (one per open database, shared by routes and the hub). */
export function avatarCache(db: AvatarDb): AvatarCache {
  let cache = caches.get(db);
  if (!cache) {
    cache = new AvatarCache(db);
    caches.set(db, cache);
  }
  return cache;
}
