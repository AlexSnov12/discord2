import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AppConfig } from './config.js';
import { validateMediaUrl } from './urls.js';
import { cookieArgs, NO_GENERIC_EXTRACTOR, runYtDlp } from './ytdlp.js';

/** Synthesized ring tone shipped with the frontend: used while the song downloads, or if it cannot. */
export const FALLBACK_RING_URL = '/sounds/llamada.mp3';
/** Route that serves the cached song (`?v=` changes with the configured URL, so caches follow it). */
export const RING_ROUTE = '/api/media/ring';

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_FILESIZE = '20M';
/** After a failed download, wait this long before trying again (each ring would retry otherwise). */
export const RING_RETRY_AFTER_MS = 10 * 60 * 1000;

const MIME_BY_EXT: Record<string, string> = {
  webm: 'audio/webm',
  opus: 'audio/ogg',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  mp3: 'audio/mpeg',
};

export interface RingFile {
  path: string;
  mime: string;
}

/** The sound the admin uploaded (replaces the song while it exists). */
export interface CustomRing {
  /** Name the admin's file had (only shown in the settings). */
  name: string;
  mime: string;
  size: number;
  durationMs: number;
  uploadedAt: number;
}

/** Sidecar with the uploaded sound's details, next to `custom-<hash>.<ext>` in `ringCacheDir`. */
const CUSTOM_META = 'custom.json';
const CUSTOM_PREFIX = 'custom-';

interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

/**
 * The «Llamar a todos» ring is a song chosen by the server owner (CALL_RING_URL). It cannot live in
 * the public repository, so the server downloads its audio once with yt-dlp into `ringCacheDir`
 * and serves it as a static file: later calls start no yt-dlp process and take no audio-relay slot.
 * Until the file is there (or when the download fails) callers get the synthesized fallback.
 * Simultaneous calls share one download; a changed URL downloads again and drops the old file.
 *
 * The admin can replace it with a sound of their own (`setCustom`, routes/ringSound.ts): it is
 * stored in the same folder (the data volume) as `custom-<hash>.<ext>` plus `custom.json`, and wins
 * over the song while it exists. Only the last upload is kept; `clearCustom` goes back to the song.
 */
export class RingTone {
  private readonly key: string | null;
  private ready: RingFile | null = null;
  private pending: Promise<RingFile | null> | null = null;
  private failedAt = 0;
  private warnedFallback = false;
  private custom: (CustomRing & { path: string; key: string }) | null = null;
  /** Uploads and resets run one after another (each one removes the files of the previous). */
  private customQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    const url = config.callRingUrl ? validateMediaUrl(config.callRingUrl) : null;
    if (config.callRingUrl && !url) log.warn({ url: config.callRingUrl }, 'CALL_RING_URL is not a valid http(s) link; using the built-in ring');
    this.key = url ? createHash('sha256').update(url.href).digest('hex').slice(0, 16) : null;
    this.custom = this.readCustom();
  }

  /** Audio URL to put in a `voice:ring`: the uploaded sound, the cached song, or the fallback (starting the download). */
  audioUrl(): string {
    if (this.custom) return `${RING_ROUTE}?v=c${this.custom.key}`;
    if (this.ready) return `${RING_ROUTE}?v=${this.key}`;
    void this.ensure();
    if (this.key && !this.warnedFallback) {
      this.warnedFallback = true;
      this.log.warn({}, 'ring song not downloaded yet: using the built-in ring tone');
    }
    return FALLBACK_RING_URL;
  }

  /** The file the route serves: the uploaded sound, else the cached song (null while there is neither). */
  file(): RingFile | null {
    if (this.custom) return { path: this.custom.path, mime: this.custom.mime };
    return this.ready;
  }

  /** Details of the uploaded sound, or null when the default ring is in use. */
  customInfo(): CustomRing | null {
    if (!this.custom) return null;
    const { name, mime, size, durationMs, uploadedAt } = this.custom;
    return { name, mime, size, durationMs, uploadedAt };
  }

  /**
   * Stores an already validated sound as the ring and deletes the one before it: only the last
   * upload is kept. The file name carries a hash of its bytes, so the `?v=` of the URL changes too.
   */
  setCustom(data: Buffer, info: { ext: string; mime: string; durationMs: number }, name: string): Promise<CustomRing> {
    return this.serialize(async () => {
      const dir = this.config.ringCacheDir;
      await mkdir(dir, { recursive: true });
      const key = createHash('sha256').update(data).digest('hex').slice(0, 16);
      const file = `${CUSTOM_PREFIX}${key}.${info.ext}`;
      const path = join(dir, file);
      await writeFile(`${path}.part`, data, { mode: 0o640 });
      await rename(`${path}.part`, path);
      const meta: CustomRing & { file: string } = {
        file,
        name,
        mime: info.mime,
        size: data.length,
        durationMs: info.durationMs,
        uploadedAt: this.now(),
      };
      await writeFile(join(dir, `${CUSTOM_META}.part`), JSON.stringify(meta), { mode: 0o640 });
      await rename(join(dir, `${CUSTOM_META}.part`), join(dir, CUSTOM_META));
      this.custom = { ...meta, path, key };
      await this.removeCustomFiles(file);
      this.log.info({ file, size: data.length }, 'custom ring sound saved');
      return this.customInfo()!;
    });
  }

  /** Back to the default ring: deletes the uploaded sound from the disk. */
  clearCustom(): Promise<void> {
    return this.serialize(async () => {
      this.custom = null;
      await rm(join(this.config.ringCacheDir, CUSTOM_META), { force: true });
      await this.removeCustomFiles(null);
      this.log.info({}, 'custom ring sound removed: back to the default ring');
    });
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.customQueue.then(task, task);
    this.customQueue = run.catch(() => undefined);
    return run;
  }

  /** Every `custom-*` file but `keep` (also `.part` leftovers of an interrupted upload). */
  private async removeCustomFiles(keep: string | null): Promise<void> {
    const dir = this.config.ringCacheDir;
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(CUSTOM_PREFIX) && name !== keep) await rm(join(dir, name), { force: true });
    }
  }

  /** The uploaded sound left by an earlier run, if its sidecar and file are both there. */
  private readCustom(): (CustomRing & { path: string; key: string }) | null {
    try {
      const meta = JSON.parse(readFileSync(join(this.config.ringCacheDir, CUSTOM_META), 'utf8')) as Partial<CustomRing & { file: string }>;
      const file = typeof meta.file === 'string' ? basename(meta.file) : '';
      const match = /^custom-([0-9a-f]{16})\.[a-z0-9]+$/.exec(file);
      if (!match || typeof meta.mime !== 'string') return null;
      const path = join(this.config.ringCacheDir, file);
      const st = statSync(path);
      if (!st.isFile() || st.size === 0) return null;
      return {
        path,
        key: match[1]!,
        name: typeof meta.name === 'string' ? meta.name : file,
        mime: meta.mime,
        size: st.size,
        durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : 0,
        uploadedAt: typeof meta.uploadedAt === 'number' ? meta.uploadedAt : st.mtimeMs,
      };
    } catch {
      return null;
    }
  }

  /**
   * Makes sure the song is cached: finds it on disk or downloads it. Concurrent calls share one
   * download; after a failure nothing is tried again for `RING_RETRY_AFTER_MS`.
   */
  ensure(): Promise<RingFile | null> {
    if (this.ready || !this.key) return Promise.resolve(this.ready);
    if (this.pending) return this.pending;
    if (this.failedAt && this.now() - this.failedAt < RING_RETRY_AFTER_MS) return Promise.resolve(null);
    this.pending = this.load()
      .then((file) => {
        if (file) {
          this.ready = file;
          this.warnedFallback = false;
        } else {
          this.failedAt = this.now();
        }
        return file;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  private async load(): Promise<RingFile | null> {
    const dir = this.config.ringCacheDir;
    const prefix = `ring-${this.key}.`;
    try {
      await mkdir(dir, { recursive: true });
      const cached = await this.find(dir, prefix);
      if (cached) return cached;

      const started = this.now();
      await runYtDlp(
        this.config,
        [
          ...cookieArgs(this.config),
          '--no-playlist',
          '--quiet',
          '--no-warnings',
          ...NO_GENERIC_EXTRACTOR,
          '--max-filesize',
          MAX_FILESIZE,
          '-f',
          'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio',
          '-o',
          join(dir, `${prefix}%(ext)s`),
          '--',
          this.config.callRingUrl!,
        ],
        { timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBytes: 64 * 1024 },
      );
      const file = await this.find(dir, prefix);
      if (!file) {
        this.log.warn({ url: this.config.callRingUrl }, 'could not download the ring song: using the built-in ring tone');
        return null;
      }
      this.log.info({ file: file.path, ms: this.now() - started }, 'ring song cached');
      // Songs of a previous CALL_RING_URL are no longer needed.
      for (const name of await readdir(dir)) {
        if (name.startsWith('ring-') && !name.startsWith(prefix)) await rm(join(dir, name), { force: true });
      }
      return file;
    } catch (err) {
      this.log.warn({ err }, 'could not prepare the ring song: using the built-in ring tone');
      return null;
    }
  }

  private async find(dir: string, prefix: string): Promise<RingFile | null> {
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix) || name.endsWith('.part')) continue;
      const mime = MIME_BY_EXT[name.slice(prefix.length).toLowerCase()];
      if (!mime) continue;
      const path = join(dir, name);
      const st = await stat(path).catch(() => null);
      if (st?.isFile() && st.size > 0) return { path, mime };
    }
    return null;
  }
}
