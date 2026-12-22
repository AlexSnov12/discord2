import Database from 'better-sqlite3';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { BackupConfig } from './config.js';
import type { DB } from './db.js';
import { isInside } from './routes/files.js';
import { STICKERS_DIR } from './routes/stickers.js';
import { WHITEBOARD_DIR } from './whiteboard.js';

/**
 * Automatic backups of what cannot be regenerated: the SQLite database (users, avatars, messages,
 * playlists…) and, from FILES_DIR, the stickers, the whiteboard images and the chat files.
 * Releases (AppImage/exe), `.estado` and anything else in FILES_DIR are left out.
 *
 * Each run writes one snapshot folder `<dir>/AAAA-MM-DD_HHMMSSZ/` (UTC):
 *   discord2.db     consistent copy made with SQLite's online backup API (safe while writing),
 *                   checked with integrity_check and left in DELETE mode (no -wal/-shm needed)
 *   files/…         same relative paths as in FILES_DIR; files unchanged since the previous
 *                   snapshot are hard links to it, so a snapshot only costs what changed
 *   manifest.json   what went in (sizes, row counts, skipped parts)
 * It is built as `<name>.partial` and renamed at the end, so a folder without that suffix is
 * always complete. Restore with scripts/restaurar-backup.sh.
 */

export const SNAPSHOT_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})Z$/;
const PARTIAL_SUFFIX = '.partial';
export const BACKUP_DB_NAME = 'discord2.db';
export const BACKUP_FILES_DIR = 'files';
export const BACKUP_MANIFEST = 'manifest.json';

export interface BackupLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface BackupOptions extends Omit<BackupConfig, 'dir' | 'hour' | 'startDelayMs'> {
  dir: string;
  /** FILES_DIR (stickers, whiteboard, chat files). Null = database only. */
  filesDir: string | null;
  now?: Date;
}

export interface BackupResult {
  name: string;
  path: string;
  dbBytes: number;
  files: { count: number; linked: number; copiedBytes: number };
  /** True when some chat files were left out to stay under `chatFilesMaxBytes`. */
  chatFilesSkipped: boolean;
  /** Chat files left out (count and size); zero when all fit. */
  chatFilesLeftOut: { count: number; bytes: number };
  removed: string[];
}

export function snapshotName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}_` +
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

/** Complete snapshots in `dir`, newest first. */
export function listSnapshots(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && SNAPSHOT_RE.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
}

function isoWeekKey(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  const weekday = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - weekday); // Thursday of this ISO week
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${week}`;
}

/**
 * Which snapshots to keep: the newest of each of the last `keepDaily` days and of each of the
 * last `keepWeekly` ISO weeks (both counted over days/weeks that have a snapshot). The newest
 * snapshot is always kept. `names` may come in any order.
 */
export function selectToKeep(names: string[], keepDaily: number, keepWeekly: number): Set<string> {
  const sorted = names.filter((n) => SNAPSHOT_RE.test(n)).sort().reverse();
  const keep = new Set<string>();
  const days = new Set<string>();
  const weeks = new Set<string>();
  for (const name of sorted) {
    const [, y, m, d] = SNAPSHOT_RE.exec(name)!;
    const day = `${y}-${m}-${d}`;
    const week = isoWeekKey(Number(y), Number(m), Number(d));
    if (!days.has(day) && days.size < keepDaily) {
      days.add(day);
      keep.add(name);
    }
    if (!weeks.has(week) && weeks.size < keepWeekly) {
      weeks.add(week);
      keep.add(name);
    }
  }
  if (sorted[0]) keep.add(sorted[0]);
  return keep;
}

/** Throws a readable error unless `dir` is an existing, writable folder. Never creates it. */
export function checkDestination(dir: string): void {
  const st = statSync(dir, { throwIfNoEntry: false });
  if (!st) {
    throw new Error(
      `backup folder ${dir} does not exist: create it on the host (BACKUP_HOST_DIR) and make it writable by uid 1000`,
    );
  }
  if (!st.isDirectory()) throw new Error(`backup destination ${dir} is not a folder`);
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    throw new Error(`backup folder ${dir} is not writable by this process (uid ${process.getuid?.() ?? '?'})`);
  }
}

interface FileEntry {
  rel: string; // "/"-separated, relative to FILES_DIR
  abs: string;
  size: number;
  mtimeMs: number;
}

/** Regular files under `root/sub`, without following symlinks; skips in-progress `.part` files. */
function walkFiles(root: string, sub: string, out: FileEntry[]): void {
  const start = join(root, sub);
  const st = lstatSync(start, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && !entry.name.endsWith('.part')) {
        const s = statSync(abs);
        out.push({ rel: relative(root, abs).split(sep).join('/'), abs, size: s.size, mtimeMs: s.mtimeMs });
      }
    }
  };
  walk(start);
}

/** Chat files listed in `chat_files` that still exist inside FILES_DIR. */
function chatFiles(db: DB, root: string): FileEntry[] {
  const rows = db.prepare('SELECT stored_path AS storedPath FROM chat_files').all() as Array<{ storedPath: string }>;
  const out: FileEntry[] = [];
  for (const { storedPath } of rows) {
    const abs = join(root, storedPath);
    if (!isInside(root, abs)) continue;
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    out.push({ rel: relative(root, abs).split(sep).join('/'), abs, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

function sameFile(a: { size: number; mtimeMs: number }, b: { size: number; mtimeMs: number }): boolean {
  return a.size === b.size && Math.floor(a.mtimeMs / 1000) === Math.floor(b.mtimeMs / 1000);
}

function count(db: Database.Database, table: string): number | null {
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } catch {
    return null;
  }
}

/**
 * Makes one snapshot and applies the rotation. Throws on any failure (the partial folder is
 * removed); the caller logs it.
 */
export async function runBackup(db: DB, opts: BackupOptions): Promise<BackupResult> {
  const dir = opts.dir;
  checkDestination(dir);

  // Leftovers of an interrupted run (process killed mid-backup).
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name.endsWith(PARTIAL_SUFFIX) && SNAPSHOT_RE.test(e.name.slice(0, -PARTIAL_SUFFIX.length))) {
      rmSync(join(dir, e.name), { recursive: true, force: true });
    }
  }

  const previous = listSnapshots(dir)[0] ?? null;
  let name = snapshotName(opts.now ?? new Date());
  if (previous && name <= previous) {
    // Same second as the previous one (or a clock that went back): never overwrite.
    const [, y, mo, d, h, mi, se] = SNAPSHOT_RE.exec(previous)!.map(Number);
    name = snapshotName(new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, se! + 1)));
  }
  const finalPath = join(dir, name);
  const work = finalPath + PARTIAL_SUFFIX;

  // What to copy from FILES_DIR.
  let files: FileEntry[] = [];
  const leftOut = { count: 0, bytes: 0 };
  if (opts.filesDir && existsSync(opts.filesDir)) {
    const root = realpathSync(opts.filesDir);
    walkFiles(root, STICKERS_DIR, files);
    walkFiles(root, WHITEBOARD_DIR, files);
    // Newest first, while they fit under the limit: one huge upload is left out on its own
    // instead of taking every other chat file out of the backup with it.
    const chat = chatFiles(db, root).sort((a, b) => b.mtimeMs - a.mtimeMs);
    let chatBytes = 0;
    for (const f of chat) {
      if (chatBytes + f.size <= opts.chatFilesMaxBytes) {
        chatBytes += f.size;
        files.push(f);
      } else {
        leftOut.count++;
        leftOut.bytes += f.size;
      }
    }
    const seen = new Set<string>();
    files = files.filter((f) => (seen.has(f.rel) ? false : (seen.add(f.rel), true)));
  }

  // Space: the database plus every file that cannot be hard-linked to the previous snapshot.
  const dbBytes = (db.pragma('page_count', { simple: true }) as number) * (db.pragma('page_size', { simple: true }) as number);
  const prevFiles = previous ? join(dir, previous, BACKUP_FILES_DIR) : null;
  const linkable = (f: FileEntry): string | null => {
    if (!prevFiles) return null;
    const p = join(prevFiles, f.rel);
    const st = statSync(p, { throwIfNoEntry: false });
    return st?.isFile() && sameFile(st, f) ? p : null;
  };
  const newBytes = files.reduce((n, f) => n + (linkable(f) ? 0 : f.size), 0);
  const fs = statfsSync(dir);
  const free = fs.bavail * fs.bsize;
  if (free - (dbBytes + newBytes) < opts.minFreeBytes) {
    throw new Error(
      `not enough free space in ${dir}: ${Math.round(free / 1048576)} MiB free, the backup needs ` +
        `${Math.round((dbBytes + newBytes) / 1048576)} MiB and BACKUP_MIN_FREE_MB must remain`,
    );
  }

  mkdirSync(work, { mode: 0o700 });
  try {
    const dbPath = join(work, BACKUP_DB_NAME);
    await db.backup(dbPath);
    const copy = new Database(dbPath);
    let counts: Record<string, number | null>;
    try {
      copy.pragma('journal_mode = DELETE');
      const check = copy.pragma('integrity_check', { simple: true });
      if (check !== 'ok') throw new Error(`integrity_check of the copy failed: ${String(check)}`);
      counts = {
        users: count(copy, 'users'),
        messages: count(copy, 'messages'),
        chat_files: count(copy, 'chat_files'),
        stickers: count(copy, 'stickers'),
      };
    } finally {
      copy.close();
    }

    let linked = 0;
    let copiedBytes = 0;
    for (const f of files) {
      const target = join(work, BACKUP_FILES_DIR, ...f.rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      const prev = linkable(f);
      if (prev) {
        try {
          linkSync(prev, target);
          linked++;
          continue;
        } catch {
          // Filesystem without hard links: fall back to a copy.
        }
      }
      try {
        copyFileSync(f.abs, target);
      } catch (err) {
        // Deleted between listing and copying: not an error.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
      utimesSync(target, new Date(f.mtimeMs), new Date(f.mtimeMs));
      copiedBytes += f.size;
    }

    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      database: { file: BACKUP_DB_NAME, bytes: statSync(dbPath).size, integrity: 'ok', counts },
      files: {
        dir: BACKUP_FILES_DIR,
        count: files.length,
        bytes: files.reduce((n, f) => n + f.size, 0),
        included: [STICKERS_DIR, WHITEBOARD_DIR, 'chat files (chat_files)'],
        chatFilesSkipped: leftOut.count > 0 ? { ...leftOut, limitBytes: opts.chatFilesMaxBytes } : null,
      },
    };
    writeFileSync(join(work, BACKUP_MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
    renameSync(work, finalPath);

    const keep = selectToKeep(listSnapshots(dir), opts.keepDaily, opts.keepWeekly);
    const removed: string[] = [];
    for (const old of listSnapshots(dir)) {
      if (keep.has(old)) continue;
      rmSync(join(dir, old), { recursive: true, force: true });
      removed.push(old);
    }

    return {
      name,
      path: finalPath,
      dbBytes: manifest.database.bytes,
      files: { count: files.length, linked, copiedBytes },
      chatFilesSkipped: leftOut.count > 0,
      chatFilesLeftOut: leftOut,
      removed,
    };
  } catch (err) {
    rmSync(work, { recursive: true, force: true });
    throw err;
  }
}

/** Milliseconds until the next `hour`:00 in the process' local time zone (TZ). */
export function msUntilHour(hour: number, now: Date = new Date()): number {
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** Runs a backup shortly after start and then every day at `config.hour`. */
export class BackupScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private stopped = false;

  constructor(
    private readonly db: DB,
    private readonly config: BackupConfig & { dir: string },
    private readonly filesDir: string | null,
    private readonly log: BackupLogger,
  ) {}

  start(): void {
    this.schedule(this.config.startDelayMs);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runNow().finally(() => this.schedule(msUntilHour(this.config.hour)));
    }, ms);
    this.timer.unref();
  }

  /** Runs one backup unless one is already running. Never throws: failures are logged. */
  async runNow(): Promise<BackupResult | null> {
    if (this.running || this.stopped) return null;
    const started = Date.now();
    const job = runBackup(this.db, { ...this.config, filesDir: this.filesDir });
    this.running = job.catch(() => undefined);
    try {
      const result = await job;
      this.log.info(
        {
          backup: result.name,
          dbBytes: result.dbBytes,
          files: result.files,
          removed: result.removed,
          ms: Date.now() - started,
        },
        'backup completed',
      );
      if (result.chatFilesSkipped) {
        this.log.warn(
          { backup: result.name, leftOut: result.chatFilesLeftOut, limitBytes: this.config.chatFilesMaxBytes },
          'backup: some chat files (the oldest or largest) left out to stay under BACKUP_CHAT_FILES_MAX_MB',
        );
      }
      return result;
    } catch (err) {
      this.log.error({ err, dir: this.config.dir }, `BACKUP FAILED: ${(err as Error).message}`);
      return null;
    } finally {
      this.running = null;
    }
  }

  /** Cancels the timer and waits for a running backup (call before closing the database). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }
}
