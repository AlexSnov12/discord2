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
