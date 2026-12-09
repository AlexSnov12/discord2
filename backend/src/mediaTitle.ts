import type { AppConfig } from './config.js';
import { isSafeServerFetchUrl } from './urls.js';
import { cookieArgs, NO_GENERIC_EXTRACTOR, runYtDlp } from './ytdlp.js';

const TITLE_TIMEOUT_MS = 25_000;
const OEMBED_TIMEOUT_MS = 5_000;
const MEDIA_FILE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm|mp4|m4v|mov|mkv)$/i;
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

/** Readable name from a direct media file link (`.../Mi%20canción.mp3` → `Mi canción`). */
export function fileTitle(url: URL): string | null {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  if (!MEDIA_FILE.test(last)) return null;
  let name = last.replace(MEDIA_FILE, '');
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep the raw name
  }
  name = name.replace(/[_]+/g, ' ').trim();
  return name || null;
}

function normalizeYoutubeWatchUrl(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  let videoId: string | undefined;

  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0];
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (url.pathname === '/watch') {
      videoId = url.searchParams.get('v')?.trim() || undefined;
    } else if (url.pathname.startsWith('/shorts/')) {
      videoId = url.pathname.slice('/shorts/'.length).split('/').filter(Boolean)[0];
    } else if (url.pathname.startsWith('/live/')) {
      videoId = url.pathname.slice('/live/'.length).split('/').filter(Boolean)[0];
    }
  }

  if (!videoId) return null;
  const normalized = new URL('https://www.youtube.com/watch');
  normalized.searchParams.set('v', videoId);
  return normalized.href;
}

async function fetchYoutubeOembedTitle(url: URL): Promise<string | null> {
  const watchUrl = normalizeYoutubeWatchUrl(url);
  if (!watchUrl) return null;

  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      { signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { title?: unknown } | null;
    if (typeof data?.title === 'string' && data.title.trim()) {
      return data.title.trim();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Title of a link added without one: the file name for direct media files, YouTube oEmbed
 * when available, otherwise the page title from yt-dlp (YouTube fallback, SoundCloud, Twitch clips…).
 * yt-dlp only gets links whose host resolves to public addresses, and never uses its generic
 * extractor (it would fetch any page the member names, following redirects). Null when it cannot tell.
 */
export async function fetchMediaTitle(config: AppConfig, url: URL): Promise<string | null> {
  const fromFile = fileTitle(url);
  if (fromFile) return fromFile;
  const fromOembed = await fetchYoutubeOembedTitle(url);
  if (fromOembed) return fromOembed;
  if (!(await isSafeServerFetchUrl(url))) return null;
  const out = await runYtDlp(
    config,
    [
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      ...NO_GENERIC_EXTRACTOR,
      '--print',
      'title',
      ...cookieArgs(config),
      '--',
      url.href,
    ],
    { timeoutMs: TITLE_TIMEOUT_MS, maxBytes: 64 * 1024 },
  );
  const title = out?.split('\n').map((l) => l.trim()).find(Boolean);
  return title && title !== 'NA' ? title : null;
}
