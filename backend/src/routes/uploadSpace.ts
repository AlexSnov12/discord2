import { lstatSync, mkdirSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { FileHttpError } from './uploadIo.js';

/**
 * Disk space for chat file uploads (files.ts, fileUploads.ts):
 *  - a per-user quota (USER_FILES_QUOTA_MB, 0 = none): what the user already stored in `chat_files` plus their
 *    uploads in progress;
 *  - a free-space margin on the files disk (FILES_MIN_FREE_MB): an upload is refused if, once every upload in
 *    progress finishes, less than that would remain;
 *  - the staging folder where `.part` files live until they are complete, and the sweep of the ones left behind.
 */

/** Hidden folder under FILES_DIR for uploads in progress (folder listings skip names starting with a dot). */
export const STAGING_DIR = '.uploads';

interface Reservation {
  userId: number;
  /** Bytes the upload will take when complete. */
  size: number;
  /** Bytes already on disk (they no longer count against the free space). */
  written: number;
}

export type FreeBytes = (path: string) => number;

const statfsFree: FreeBytes = (path) => {
  const info = statfsSync(path);
  return Number(info.bavail) * Number(info.bsize);
};

export class UploadSpace {
  private readonly reservations = new Map<string, Reservation>();
  private readonly storedBy;

  constructor(
    db: DB,
    private readonly config: Pick<AppConfig, 'userFilesQuotaBytes' | 'filesMinFreeBytes'>,
    private readonly freeBytes: FreeBytes = statfsFree,
  ) {
    this.storedBy = db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM chat_files WHERE user_id = ?');
  }

  /**
   * Most bytes `userId` may upload now under `root` (quota and free space, minus what other uploads in progress
   * will still take). Throws 413 / 507 with a readable reason when not even `atLeast` bytes fit.
   */
  room(userId: number, root: string, atLeast = 1): number {
    let quotaLeft = Number.POSITIVE_INFINITY;
    if (this.config.userFilesQuotaBytes > 0) {
      const stored = (this.storedBy.get(userId) as { n: number }).n;
      let pending = 0;
      for (const r of this.reservations.values()) if (r.userId === userId) pending += r.size;
      quotaLeft = this.config.userFilesQuotaBytes - stored - pending;
      if (quotaLeft < atLeast) throw new FileHttpError(413, 'Has llenado tu cuota de archivos: borra alguno antes de subir más');
    }
    let stillToWrite = 0;
    for (const r of this.reservations.values()) stillToWrite += Math.max(0, r.size - r.written);
    const diskLeft = this.freeBytes(root) - stillToWrite - this.config.filesMinFreeBytes;
    if (diskLeft < atLeast) throw new FileHttpError(507, 'El servidor no tiene espacio libre suficiente para este archivo');
    return Math.min(quotaLeft, diskLeft);
  }

  /** Counts an upload in progress (until `release`). */
  reserve(key: string, userId: number, size: number): void {
    this.reservations.set(key, { userId, size, written: 0 });
  }

  /** Updates how much of a reserved upload is already on disk. */
  wrote(key: string, written: number): void {
    const r = this.reservations.get(key);
    if (r) r.written = written;
  }

  release(key: string): void {
    this.reservations.delete(key);
  }
}

/** Creates (if needed) and returns the staging folder under `root`, refusing a symlink in its place. */
export function stagingDir(root: string): string {
  const dir = join(root, STAGING_DIR);
  let st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) {
    mkdirSync(dir, { mode: 0o750 });
    st = lstatSync(dir);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new FileHttpError(500, 'Invalid staging folder');
  return dir;
}

/**
 * Deletes `.part` files under `root` not written to for `idleMs` (uploads cut by a crash, a kill or a power cut,
 * which no request will ever finish). Walks the staging folder and, for `.part` files left by older versions,
 * the folders up to `maxDepth`, without following symlinks. Returns how many it deleted.
 */
export function sweepStaleParts(root: string, idleMs: number, now = Date.now(), maxDepth = 4): number {
  let removed = 0;
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (depth < maxDepth) walk(abs, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.part')) {
        const st = lstatSync(abs, { throwIfNoEntry: false });
        if (st && now - st.mtimeMs > idleMs) {
          rmSync(abs, { force: true });
          removed += 1;
        }
      }
    }
  };
  walk(root, 0);
  return removed;
}
