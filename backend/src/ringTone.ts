import { createHash } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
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
 */
export class RingTone {
  private readonly key: string | null;
  private ready: RingFile | null = null;
  private pending: Promise<RingFile | null> | null = null;
  private failedAt = 0;
  private warnedFallback = false;

  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    const url = config.callRingUrl ? validateMediaUrl(config.callRingUrl) : null;
    if (config.callRingUrl && !url) log.warn({ url: config.callRingUrl }, 'CALL_RING_URL is not a valid http(s) link; using the built-in ring');
    this.key = url ? createHash('sha256').update(url.href).digest('hex').slice(0, 16) : null;
  }

  /** Audio URL to put in a `voice:ring`: the cached song, or the fallback (starting the download). */
  audioUrl(): string {
    if (this.ready) return `${RING_ROUTE}?v=${this.key}`;
    void this.ensure();
    if (this.key && !this.warnedFallback) {
      this.warnedFallback = true;
      this.log.warn({}, 'ring song not downloaded yet: using the built-in ring tone');
    }
    return FALLBACK_RING_URL;
  }

  /** The cached file, if downloaded (for the route). */
  file(): RingFile | null {
    return this.ready;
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
