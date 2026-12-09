import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AppConfig } from './config.js';
import type { DB } from './db.js';
import { isInside, resolveFilesDir } from './routes/files.js';

/**
 * Shared whiteboard ("Pizarrón"): an authoritative store of Excalidraw elements.
 *
 * Elements are opaque JSON for the server except for the fields it needs to merge
 * concurrent edits: `id`, `version`, `versionNonce` and `isDeleted`. The merge rule is the
 * same one Excalidraw uses between peers (higher version wins; on a tie the lower
 * versionNonce wins), so every client converges on the same scene. Deletions are
 * tombstones (`isDeleted: true` with a higher version) so a late update cannot bring an
 * element back; old tombstones are pruned when the server starts.
 */

export const BOARD_ID = 'main';
/** Largest single element accepted (a long free-hand stroke is ~40 KB). */
export const MAX_ELEMENT_BYTES = 128 * 1024;
/** Most elements accepted in one `whiteboard:update`. */
export const MAX_ELEMENTS_PER_UPDATE = 500;
/** Tombstones older than this are deleted on startup. */
export const TOMBSTONE_TTL_MS = 7 * 24 * 3600 * 1000;
/** Unreferenced image files older than this are deleted on startup. */
export const ORPHAN_FILE_TTL_MS = 24 * 3600 * 1000;
/** Folder (inside FILES_DIR) holding pasted images; the dot hides it from the file browser. */
export const WHITEBOARD_DIR = '.whiteboard';

/** Element types a client may create. Embeds/iframes are refused (they would load arbitrary sites). */
const ALLOWED_TYPES = new Set([
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'line',
  'freedraw',
  'text',
  'image',
  'frame',
  'magicframe',
]);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export interface WhiteboardElement {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  [key: string]: unknown;
}

export interface ApplyResult {
  /** Elements that changed the board: broadcast these to the other viewers. */
  accepted: WhiteboardElement[];
  /** The server's newer copy of elements the sender was behind on: send these back to it. */
  stale: WhiteboardElement[];
  /** Ids refused (invalid or over a limit). */
  rejected: string[];
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
const EXT: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

/** Byte-level image check (the declared type is never trusted). SVG is refused on purpose. */
export function sniffWhiteboardImage(buf: Buffer): ImageMime | null {
  if (buf.length >= 33 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return buf.toString('latin1', 12, 16) === 'IHDR' ? 'image/png' : null;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 16 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return ['VP8 ', 'VP8L', 'VP8X'].includes(buf.toString('latin1', 12, 16)) ? 'image/webp' : null;
  }
  if (buf.length >= 10 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'image/gif';
  return null;
}

/** Validates one incoming element; returns it (unchanged) or null. */
export function validateElement(raw: unknown): WhiteboardElement | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const el = raw as Record<string, unknown>;
  if (typeof el.id !== 'string' || !ID_PATTERN.test(el.id)) return null;
  if (typeof el.type !== 'string' || !ALLOWED_TYPES.has(el.type)) return null;
  if (!Number.isSafeInteger(el.version) || (el.version as number) < 1) return null;
  if (!Number.isSafeInteger(el.versionNonce)) return null;
  if (el.isDeleted !== undefined && typeof el.isDeleted !== 'boolean') return null;
  if (el.link !== undefined && el.link !== null) {
    if (typeof el.link !== 'string' || el.link.length > 2048 || !/^https?:\/\//i.test(el.link)) return null;
  }
  if (el.type === 'image' && el.fileId !== null && el.fileId !== undefined) {
    if (typeof el.fileId !== 'string' || !FILE_ID_PATTERN.test(el.fileId)) return null;
  }
  return { ...(el as WhiteboardElement), isDeleted: el.isDeleted === true };
}

/** True when `incoming` should replace `current` (Excalidraw's peer-merge rule). */
export function incomingWins(current: WhiteboardElement | undefined, incoming: WhiteboardElement): boolean {
  if (!current) return true;
  if (incoming.version !== current.version) return incoming.version > current.version;
  return incoming.versionNonce < current.versionNonce;
}

export interface WhiteboardOptions {
  maxElements: number;
  maxImages: number;
  maxImageBytes: number;
}

export function whiteboardOptions(config: AppConfig): WhiteboardOptions {
  return {
    maxElements: config.whiteboardMaxElements,
    maxImages: config.whiteboardMaxImages,
    maxImageBytes: config.whiteboardMaxImageBytes,
  };
}

export class Whiteboard {
  private readonly elements = new Map<string, WhiteboardElement>();
  private liveCount = 0;
  private readonly upsert;
  private readonly upsertMany;

  constructor(
    private readonly db: DB,
    private readonly config: AppConfig,
    readonly options: WhiteboardOptions = whiteboardOptions(config),
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS whiteboard_elements (
        board_id   TEXT    NOT NULL,
        element_id TEXT    NOT NULL,
        version    INTEGER NOT NULL,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        data       TEXT    NOT NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (board_id, element_id)
      );
      CREATE TABLE IF NOT EXISTS whiteboard_files (
        id          TEXT    PRIMARY KEY,
        board_id    TEXT    NOT NULL,
        stored_path TEXT    NOT NULL,
        mime_type   TEXT    NOT NULL,
        size        INTEGER NOT NULL,
        user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at  INTEGER NOT NULL
      );
    `);
    this.upsert = db.prepare(`
      INSERT INTO whiteboard_elements (board_id, element_id, version, is_deleted, data, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (board_id, element_id) DO UPDATE SET
        version = excluded.version, is_deleted = excluded.is_deleted, data = excluded.data,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `);
    this.upsertMany = db.transaction((rows: WhiteboardElement[], userId: number | null, now: number) => {
      for (const el of rows) {
        this.upsert.run(BOARD_ID, el.id, el.version, el.isDeleted ? 1 : 0, JSON.stringify(el), userId, now);
      }
    });

    this.prune(Date.now());
    const rows = db
      .prepare('SELECT data FROM whiteboard_elements WHERE board_id = ?')
      .all(BOARD_ID) as Array<{ data: string }>;
    for (const row of rows) {
      try {
        const el = validateElement(JSON.parse(row.data));
        if (!el) continue;
        this.elements.set(el.id, el);
        if (!el.isDeleted) this.liveCount++;
      } catch {
        /* skip corrupt row */
      }
    }
  }

  /** Non-deleted elements: what a viewer needs to draw the board. */
  snapshot(): WhiteboardElement[] {
    return [...this.elements.values()].filter((el) => !el.isDeleted);
  }

  get size(): number {
    return this.liveCount;
  }

  /** Merges a client batch. Never throws for a bad element: it is listed in `rejected`. */
  apply(rawElements: unknown[], userId: number | null): ApplyResult {
    const result: ApplyResult = { accepted: [], stale: [], rejected: [] };
    for (const raw of rawElements) {
      const el = validateElement(raw);
      const rawId = (raw as { id?: unknown } | null)?.id;
      if (!el) {
        if (typeof rawId === 'string') result.rejected.push(rawId.slice(0, 64));
        continue;
      }
      if (Buffer.byteLength(JSON.stringify(el)) > MAX_ELEMENT_BYTES) {
        result.rejected.push(el.id);
        continue;
      }
      const current = this.elements.get(el.id);
      if (!incomingWins(current, el)) {
        // Sender is behind (or sent a duplicate): hand it the server copy if it differs.
        if (current && (current.version !== el.version || current.versionNonce !== el.versionNonce)) {
          result.stale.push(current);
        }
        continue;
      }
      const wasLive = current !== undefined && !current.isDeleted;
      if (!el.isDeleted && !wasLive && this.liveCount >= this.options.maxElements) {
        result.rejected.push(el.id);
        continue;
      }
      this.elements.set(el.id, el);
      this.liveCount += (el.isDeleted ? 0 : 1) - (wasLive ? 1 : 0);
      result.accepted.push(el);
    }
    if (result.accepted.length > 0) this.upsertMany(result.accepted, userId, Date.now());
    return result;
  }

  /** Deletes every element (admin action). Returns the tombstones to broadcast. */
  clear(userId: number | null): WhiteboardElement[] {
    const tombstones: WhiteboardElement[] = [];
    for (const el of this.elements.values()) {
      if (el.isDeleted) continue;
      tombstones.push({ ...el, isDeleted: true, version: el.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 31) });
    }
    for (const t of tombstones) this.elements.set(t.id, t);
    this.liveCount = 0;
    if (tombstones.length > 0) this.upsertMany(tombstones, userId, Date.now());
    return tombstones;
  }

  // ---- images --------------------------------------------------------------

  private dir(): string {
    const root = resolveFilesDir(this.config);
    const dir = join(root, WHITEBOARD_DIR);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  fileCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM whiteboard_files WHERE board_id = ?').get(BOARD_ID) as { n: number }).n;
  }

  hasFile(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM whiteboard_files WHERE id = ?').get(id) !== undefined;
  }

  /** Stores an already validated image. Idempotent: an existing id is kept as is. */
  saveFile(id: string, buffer: Buffer, mime: ImageMime, userId: number): void {
    if (this.hasFile(id)) return;
    const name = `${id}.${EXT[mime]}`;
    writeFileSync(join(this.dir(), name), buffer, { mode: 0o640 });
    this.db
      .prepare(
        'INSERT INTO whiteboard_files (id, board_id, stored_path, mime_type, size, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, BOARD_ID, join(WHITEBOARD_DIR, name), mime, buffer.length, userId, Date.now());
  }

  /** Absolute path + type of a stored image, re-checked to live inside FILES_DIR. */
  filePath(id: string): { path: string; mime: string } | null {
    const row = this.db.prepare('SELECT stored_path AS p, mime_type AS mime FROM whiteboard_files WHERE id = ?').get(id) as
      | { p: string; mime: string }
      | undefined;
    if (!row) return null;
    try {
      const root = realpathSync(resolveFilesDir(this.config));
      const real = realpathSync(resolve(root, row.p));
      if (!isInside(root, real)) return null;
      return { path: real, mime: row.mime };
    } catch {
      return null;
    }
  }

  /** Startup cleanup: old tombstones and images no live element uses any more. */
  private prune(now: number): void {
    this.db
      .prepare('DELETE FROM whiteboard_elements WHERE board_id = ? AND is_deleted = 1 AND updated_at < ?')
      .run(BOARD_ID, now - TOMBSTONE_TTL_MS);
    const used = new Set<string>();
    for (const { data } of this.db
      .prepare("SELECT data FROM whiteboard_elements WHERE board_id = ? AND is_deleted = 0 AND data LIKE '%\"fileId\"%'")
      .all(BOARD_ID) as Array<{ data: string }>) {
      try {
        const fileId = (JSON.parse(data) as { fileId?: unknown }).fileId;
        if (typeof fileId === 'string') used.add(fileId);
      } catch {
        /* ignore */
      }
    }
    const files = this.db
      .prepare('SELECT id, created_at AS createdAt FROM whiteboard_files WHERE board_id = ?')
      .all(BOARD_ID) as Array<{ id: string; createdAt: number }>;
    for (const f of files) {
      if (used.has(f.id) || f.createdAt > now - ORPHAN_FILE_TTL_MS) continue;
      const found = this.filePath(f.id);
      try {
        if (found && existsSync(found.path)) unlinkSync(found.path);
      } catch {
        continue; // keep the row if the file could not be removed
      }
      this.db.prepare('DELETE FROM whiteboard_files WHERE id = ?').run(f.id);
    }
  }
}
