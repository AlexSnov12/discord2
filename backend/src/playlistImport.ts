import type { AppConfig } from './config.js';
import { extractYouTubePlaylistId, validateMediaUrl } from './urls.js';
import { NO_GENERIC_EXTRACTOR, runYtDlp } from './ytdlp.js';

export const MAX_IMPORT_TRACKS = 1000;
const IMPORT_TIMEOUT_MS = 60_000;
const IMPORT_MAX_BYTES = 16 * 1024 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export interface ImportedTrack {
  url: string;
  title: string;
  channel: string | null;
  durationSec: number | null;
  thumbnail: string | null;
}

export interface ImportedPlaylist {
  source: 'youtube';
  sourceUrl: string;
  title: string;
  channel: string | null;
  tracks: ImportedTrack[];
}

interface RawEntry {
  id?: unknown;
  title?: unknown;
  channel?: unknown;
  uploader?: unknown;
  duration?: unknown;
  thumbnails?: Array<{ url?: unknown }>;
}

/** Canonical playlist URL built from the id (never the raw user URL), or null when not importable. */
export function canonicalPlaylistUrl(rawUrl: unknown): string | null {
  const url = validateMediaUrl(rawUrl);
  if (!url) return null;
  const id = extractYouTubePlaylistId(url);
  return id ? `https://www.youtube.com/playlist?list=${id}` : null;
}

export function parseYouTubePlaylist(raw: string, sourceUrl: string): ImportedPlaylist | null {
  let data: { title?: unknown; channel?: unknown; uploader?: unknown; entries?: RawEntry[] };
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || !Array.isArray(data.entries)) return null;
  const tracks: ImportedTrack[] = [];
  for (const e of data.entries) {
    const id = typeof e.id === 'string' ? e.id : '';
    const title = typeof e.title === 'string' ? e.title.trim() : '';
    if (!VIDEO_ID.test(id) || !title || /^\[(private|deleted) video\]$/i.test(title)) continue;
    const thumb = e.thumbnails?.find((t) => typeof t.url === 'string')?.url;
    tracks.push({
      url: `https://www.youtube.com/watch?v=${id}`,
      title: title.slice(0, 200),
      channel: typeof e.channel === 'string' ? e.channel : typeof e.uploader === 'string' ? e.uploader : null,
      durationSec: typeof e.duration === 'number' && Number.isFinite(e.duration) ? Math.round(e.duration) : null,
      thumbnail: typeof thumb === 'string' && /^https?:\/\//.test(thumb) ? thumb : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    });
    if (tracks.length >= MAX_IMPORT_TRACKS) break;
  }
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 120) : 'Playlist de YouTube';
  const channel = typeof data.channel === 'string' ? data.channel : typeof data.uploader === 'string' ? data.uploader : null;
  return { source: 'youtube', sourceUrl, title, channel, tracks };
}

const cache = new Map<string, { at: number; value: ImportedPlaylist }>();

/** Clears the short-lived import cache (tests). */
export function clearImportCache(): void {
  cache.clear();
}

/**
 * Imports a YouTube playlist with `yt-dlp --flat-playlist` (metadata only, up
 * to MAX_IMPORT_TRACKS). Results are cached for a few minutes so previewing and
 * then saving/adding does not query YouTube twice; `force` bypasses the cache.
 */
export async function importYouTubePlaylist(
  config: AppConfig,
  rawUrl: unknown,
  opts: { force?: boolean } = {},
): Promise<ImportedPlaylist | null> {
  const sourceUrl = canonicalPlaylistUrl(rawUrl);
  if (!sourceUrl) return null;
  const hit = cache.get(sourceUrl);
  if (!opts.force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const raw = await runYtDlp(
    config,
    [
      '--flat-playlist',
      '--dump-single-json',
      '--no-warnings',
      ...NO_GENERIC_EXTRACTOR,
      '--playlist-end',
      String(MAX_IMPORT_TRACKS),
      '--',
      sourceUrl,
    ],
    { timeoutMs: IMPORT_TIMEOUT_MS, maxBytes: IMPORT_MAX_BYTES },
  );
  if (!raw) return null;
  const value = parseYouTubePlaylist(raw, sourceUrl);
  if (value) cache.set(sourceUrl, { at: Date.now(), value });
  return value;
}
