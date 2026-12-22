import { useEffect, useState } from 'react';
import { stickerImageUrl } from '../api/client.js';

/**
 * Animated stickers, measured and restarted in the client.
 *
 * The length of one loop is read from the WebP itself (the sum of its `ANMF` frame durations)
 * instead of being stored by the server: the image is already downloaded to show it (and kept
 * by the HTTP cache), stickers uploaded before this change work without a migration or a
 * backfill, and the parser is a few lines.
 *
 * Every <img> with the same URL shares one animation clock in Chromium, so a sticker seen
 * earlier (picker, chat, another reaction) would start mid-loop. A fresh object URL is a new
 * image whose animation starts at frame 0: that is how it is lined up with its sound.
 */

const MAX_CACHED = 30;
const blobs = new Map<string, Promise<Blob | null>>();
const durations = new Map<string, Promise<number | null>>();

/** Browsers play frames of 10 ms or less at 100 ms (the GIF/WebP de-facto rule). */
const frameMs = (ms: number) => (ms <= 10 ? 100 : ms);

/** Length of one loop of an animated WebP in ms, or null when it is not one. */
export function webpAnimationMs(bytes: Uint8Array): number | null {
  const text = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  const u24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
  const u32 = (at: number) => (u24(at) | (bytes[at + 3]! << 24)) >>> 0;
  if (bytes.length < 12 || text(0) !== 'RIFF' || text(8) !== 'WEBP') return null;
  let total = 0;
  let frames = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = u32(at + 4);
    if (text(at) === 'ANMF' && at + 8 + 15 <= bytes.length) {
      total += frameMs(u24(at + 8 + 12));
      frames++;
    }
    at += 8 + size + (size & 1);
  }
  return frames > 0 ? total : null;
}

function remember<T>(map: Map<string, Promise<T>>, key: string, value: Promise<T>): Promise<T> {
  map.set(key, value);
  if (map.size > MAX_CACHED) map.delete(map.keys().next().value as string);
  return value;
}

/** The sticker image bytes (from the HTTP cache when it was already shown). */
export function loadStickerBlob(stickerId: string): Promise<Blob | null> {
  return (
    blobs.get(stickerId) ??
    remember(
      blobs,
      stickerId,
      fetch(stickerImageUrl(stickerId), { credentials: 'include' })
        .then((res) => (res.ok ? res.blob() : null))
        .catch(() => null)
        .then((blob) => {
          if (!blob) blobs.delete(stickerId); // let a later call retry
          return blob;
        }),
    )
  );
}

/** Length of one loop of the sticker's animation in ms (null: still image or unknown). */
export function stickerAnimationMs(stickerId: string): Promise<number | null> {
  return (
    durations.get(stickerId) ??
    remember(
      durations,
      stickerId,
      loadStickerBlob(stickerId)
        .then((blob) => (blob ? blobBytes(blob) : null))
        .then((buf) => (buf ? webpAnimationMs(new Uint8Array(buf)) : null))
        .catch(() => null),
    )
  );
}

/** The blob's bytes (FileReader where `Blob.arrayBuffer` is missing, e.g. older engines and jsdom). */
function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

const canMakeObjectUrls = () => typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';

/**
 * Image source for a sticker that restarts its animation from frame 0 every time `restartKey`
 * changes to a value above 0 (with 0 it is the plain URL). Falls back to the plain URL when the
 * bytes cannot be loaded.
 */
export function useRestartableStickerSrc(stickerId: string | null, restartKey: number): string | undefined {
  const plain = stickerId ? stickerImageUrl(stickerId) : undefined;
  const [fresh, setFresh] = useState<{ key: number; url: string } | null>(null);
  useEffect(() => {
    if (!stickerId || restartKey <= 0 || !canMakeObjectUrls()) return;
    let url: string | null = null;
    let alive = true;
    void loadStickerBlob(stickerId).then((blob) => {
      if (!alive || !blob) return;
      url = URL.createObjectURL(blob);
      setFresh({ key: restartKey, url });
    });
    return () => {
      alive = false;
      // Revoked when replaced by the next restart or on unmount (the image keeps its frames).
      if (url) URL.revokeObjectURL(url);
    };
  }, [stickerId, restartKey]);
  if (restartKey <= 0 || !fresh) return plain;
  return fresh.url;
}

/** Test helper. */
export function resetStickerAnimationForTests(): void {
  blobs.clear();
  durations.clear();
}
