import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type DB } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import {
  BackupScheduler,
  checkCopyInWorker,
  listSnapshots,
  msUntilHour,
  runBackup,
  selectToKeep,
  snapshotName,
  startupBackupDelayMs,
  type BackupOptions,
} from '../src/backup.js';

let tmp: string;
let db: DB;
let filesDir: string;
let backupDir: string;

function opts(over: Partial<BackupOptions> = {}): BackupOptions {
  return {
    dir: backupDir,
    filesDir,
    keepDaily: 7,
    keepWeekly: 4,
    chatFilesMaxBytes: 1024 * 1024,
    minFreeBytes: 0,
    ...over,
  };
}

function seed(): void {
  const now = Date.now();
  db.prepare("INSERT INTO users (username, password_hash, avatar_url, created_at) VALUES ('ana', 'h', 'data:image/png;base64,AAAA', ?)").run(now);
  const channel = (db.prepare("SELECT id FROM channels WHERE type = 'text' LIMIT 1").get() as { id: number }).id;
  const insert = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, 1, ?, ?)');
  for (let i = 0; i < 50; i++) insert.run(channel, `mensaje ${i}`, now + i);

  mkdirSync(join(filesDir, 'stickers', 'pack1'), { recursive: true });
  writeFileSync(join(filesDir, 'stickers', 'pack1', 'a.webp'), 'sticker-a');
  writeFileSync(join(filesDir, 'stickers', 'pack1', 'b.webp.part'), 'en curso');
  mkdirSync(join(filesDir, '.whiteboard'), { recursive: true });
  writeFileSync(join(filesDir, '.whiteboard', 'img.png'), 'pizarron');
  mkdirSync(join(filesDir, 'general'), { recursive: true });
  writeFileSync(join(filesDir, 'general', 'x-doc.pdf'), 'documento');
  db.prepare(
    "INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES ('x', 'doc.pdf', 'general/x-doc.pdf', 'general', 9, 'application/pdf', 1, ?)",
  ).run(now);
  // Not backed up: releases and anything not referenced.
  writeFileSync(join(filesDir, 'discord2.AppImage'), 'binario');
  writeFileSync(join(filesDir, 'general', 'suelto.txt'), 'sin fila');
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'discord2-backup-'));
  filesDir = join(tmp, 'files');
  backupDir = join(tmp, 'backups');
  mkdirSync(filesDir);
  mkdirSync(backupDir);
  db = createDatabase(join(tmp, 'data', 'discord2.db'));
  seed();
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('runBackup', () => {
  it('writes a consistent copy that restores with all the data', async () => {
    const result = await runBackup(db, opts({ now: new Date('2026-12-11T04:00:00Z') }));
    expect(result.name).toBe('2026-12-11_040000Z');
    const snap = join(backupDir, result.name);
    expect(existsSync(join(snap, 'discord2.db-wal'))).toBe(false);

    // Writes after the backup do not reach it.
    db.prepare("UPDATE users SET username = 'cambiado'").run();

    const files = (dir: string, prefix = ''): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
      );
    expect(files(join(snap, 'files')).sort()).toEqual(['.whiteboard/img.png', 'general/x-doc.pdf', 'stickers/pack1/a.webp']);

    const manifest = JSON.parse(readFileSync(join(snap, 'manifest.json'), 'utf8'));
    expect(manifest.database.integrity).toBe('ok');
    expect(manifest.database.counts).toMatchObject({ users: 1, messages: 50, chat_files: 1 });

    // Restore as scripts/restaurar-backup.sh does: copy the file in place of the database.
    const restoredPath = join(tmp, 'restored', 'discord2.db');
    mkdirSync(join(tmp, 'restored'));
    copyFileSync(join(snap, 'discord2.db'), restoredPath);
    const restored = createDatabase(restoredPath);
    try {
      expect(restored.pragma('integrity_check', { simple: true })).toBe('ok');
      const user = restored.prepare('SELECT username, avatar_url FROM users').get() as { username: string; avatar_url: string };
      expect(user).toEqual({ username: 'ana', avatar_url: 'data:image/png;base64,AAAA' });
      expect((restored.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(50);
    } finally {
      restored.close();
    }
  });

  it('hard-links unchanged files to the previous snapshot', async () => {
    const first = await runBackup(db, opts({ now: new Date('2026-12-10T04:00:00Z') }));
    writeFileSync(join(filesDir, '.whiteboard', 'nuevo.png'), 'nuevo');
    const second = await runBackup(db, opts({ now: new Date('2026-12-11T04:00:00Z') }));
    expect(second.files).toMatchObject({ count: 4, linked: 3 });
    const a = statSync(join(backupDir, first.name, 'files', 'stickers', 'pack1', 'a.webp'));
    const b = statSync(join(backupDir, second.name, 'files', 'stickers', 'pack1', 'a.webp'));
    expect(b.ino).toBe(a.ino);
  });

  it('leaves chat files out above the size limit', async () => {
    const result = await runBackup(db, opts({ chatFilesMaxBytes: 4 }));
    expect(result.chatFilesSkipped).toBe(true);
    expect(result.chatFilesLeftOut).toEqual({ count: 1, bytes: 9 });
    expect(existsSync(join(result.path, 'files', 'general'))).toBe(false);
    expect(existsSync(join(result.path, 'files', 'stickers', 'pack1', 'a.webp'))).toBe(true);
  });

  it('leaves out only the chat files that do not fit, newest kept first', async () => {
    const add = (id: string, name: string, body: string, mtime: number) => {
      const p = join(filesDir, 'general', name);
      writeFileSync(p, body);
      utimesSync(p, mtime, mtime);
      db.prepare(
        "INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES (?, ?, ?, 'general', ?, 'x', 1, 0)",
      ).run(id, name, `general/${name}`, body.length);
    };
    const t = Date.now() / 1000;
    add('big', 'grande.mkv', 'x'.repeat(100), t - 10); // one huge upload
    add('old', 'vieja.png', 'y'.repeat(30), t - 1000);
    add('new', 'nueva.png', 'z'.repeat(30), t);
    // Limit 70: nueva (30) + doc (9, seeded now) fit; grande (100) does not; vieja (30) still fits.
    const result = await runBackup(db, opts({ chatFilesMaxBytes: 70 }));
    const saved = (name: string) => existsSync(join(result.path, 'files', 'general', name));
    expect(saved('nueva.png')).toBe(true);
    expect(saved('x-doc.pdf')).toBe(true);
    expect(saved('vieja.png')).toBe(true);
    expect(saved('grande.mkv')).toBe(false);
    expect(result.chatFilesLeftOut).toEqual({ count: 1, bytes: 100 });
    const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf8'));
    expect(manifest.files.chatFilesSkipped).toMatchObject({ count: 1, bytes: 100, limitBytes: 70 });
  });

  it('rotates old snapshots', async () => {
    for (let day = 1; day <= 20; day++) {
      await runBackup(db, opts({ keepDaily: 3, keepWeekly: 2, now: new Date(Date.UTC(2026, 11, day, 4)) }));
    }
    // Dec 18-20 (daily) + Dec 13, the last of the previous ISO week (Dec 14-20 is already covered).
    expect(listSnapshots(backupDir)).toEqual(['2026-12-20_040000Z', '2026-12-19_040000Z', '2026-12-18_040000Z', '2026-12-13_040000Z']);
  });

  it('never overwrites a snapshot made in the same second', async () => {
    const now = new Date('2026-12-11T04:00:00Z');
    const a = await runBackup(db, opts({ now }));
    const b = await runBackup(db, opts({ now }));
    expect(b.name).not.toBe(a.name);
    expect(b.name > a.name).toBe(true);
  });

  it('fails without leaving anything when the destination is missing or full', async () => {
    await expect(runBackup(db, opts({ dir: join(tmp, 'no-existe') }))).rejects.toThrow(/does not exist/);
    expect(existsSync(join(tmp, 'no-existe'))).toBe(false);
    await expect(runBackup(db, opts({ minFreeBytes: Number.MAX_SAFE_INTEGER }))).rejects.toThrow(/not enough free space/);
    expect(readdirSync(backupDir)).toEqual([]);
  });

  it('removes partial snapshots left by an interrupted run', async () => {
    mkdirSync(join(backupDir, '2026-12-01_040000Z.partial'));
    await runBackup(db, opts());
    expect(readdirSync(backupDir).some((n) => n.endsWith('.partial'))).toBe(false);
  });
});

describe('without freezing the server', () => {
  it('lets timers run while the backup is in progress', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    try {
      await runBackup(db, opts());
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });

  it('checks the copy in a worker thread and reports a corrupt one', async () => {
    const copy = join(tmp, 'copia.db');
    await db.backup(copy);
    const ok = await checkCopyInWorker(copy);
    expect(ok.check).toBe('ok');
    expect(ok.counts.users).toBe(1);
    expect(ok.counts.messages).toBe(50);

    writeFileSync(join(tmp, 'roto.db'), Buffer.alloc(8192, 7));
    await expect(checkCopyInWorker(join(tmp, 'roto.db'))).rejects.toThrow(/checking the copy failed/);
  });
});

describe('backup at start', () => {
  const config = { hour: 4, startDelayMs: 120_000 };

  it('skips it when a snapshot newer than the last daily slot exists', () => {
    const now = new Date(2026, 11, 22, 10, 0, 0); // local 10:00, slot was today 04:00
    const fresh = snapshotName(new Date(2026, 11, 22, 4, 0, 5));
    expect(startupBackupDelayMs(fresh, config, now)).toBeNull();
  });

  it('runs it after a random delay when the last slot was missed', () => {
    const now = new Date(2026, 11, 22, 10, 0, 0);
    const old = snapshotName(new Date(2026, 11, 21, 4, 0, 0));
    expect(startupBackupDelayMs(old, config, now, () => 0)).toBe(120_000);
    expect(startupBackupDelayMs(old, config, now, () => 0.5)).toBe(180_000);
    expect(startupBackupDelayMs(null, config, now, () => 0.999)).toBeLessThan(240_000);
  });
});

describe('BackupScheduler', () => {
  it('logs a failure instead of throwing', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const config = { ...loadConfig({ JWT_SECRET: 'x'.repeat(20), SERVER_INVITE_CODE: 'a', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' }).backup, dir: join(tmp, 'falta') };
    const scheduler = new BackupScheduler(db, config, filesDir, log);
    expect(await scheduler.runNow()).toBeNull();
    expect(log.error).toHaveBeenCalledOnce();
    expect(log.error.mock.calls[0]![1]).toMatch(/^BACKUP FAILED: backup folder .* does not exist/);
    await scheduler.stop();
  });

  it('logs a completed backup', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = new BackupScheduler(db, { ...opts(), hour: 4, startDelayMs: 0 }, filesDir, log);
    const result = await scheduler.runNow();
    expect(result?.name).toMatch(/^\d{4}-\d{2}-\d{2}_\d{6}Z$/);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ backup: result!.name }), 'backup completed');
    await scheduler.stop();
  });
});

describe('helpers', () => {
  it('names snapshots in UTC without characters NTFS rejects', () => {
    expect(snapshotName(new Date('2026-01-02T03:04:05Z'))).toBe('2026-01-02_030405Z');
  });

  it('keeps the newest per day and per week', () => {
    const keep = selectToKeep(['2026-12-11_040000Z', '2026-12-11_120000Z', '2026-12-10_040000Z'], 1, 0);
    expect([...keep]).toEqual(['2026-12-11_120000Z']);
  });

  it('computes the delay to the next daily run', () => {
    const now = new Date(2026, 11, 11, 3, 30, 0);
    expect(msUntilHour(4, now)).toBe(30 * 60 * 1000);
    expect(msUntilHour(3, now)).toBe(23.5 * 60 * 60 * 1000);
  });

  it('reads the BACKUP_* settings', () => {
    const base = { JWT_SECRET: 'x'.repeat(20), SERVER_INVITE_CODE: 'a', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' };
    expect(loadConfig(base).backup).toMatchObject({ dir: null, keepDaily: 7, keepWeekly: 4, hour: 4 });
    expect(loadConfig({ ...base, BACKUP_DIR: '/backups', BACKUP_KEEP_DAILY: '3', BACKUP_HOUR: '23' }).backup).toMatchObject({
      dir: '/backups',
      keepDaily: 3,
      hour: 23,
    });
    expect(() => loadConfig({ ...base, BACKUP_HOUR: '24' })).toThrow(/BACKUP_HOUR/);
  });
});
