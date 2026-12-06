export type MediaKind = 'youtube' | 'tiktok' | 'audio' | 'video' | 'unsupported';

export interface MediaClassification {
  kind: MediaKind;
  youtubeId: string | null;
}

const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const AUDIO_EXTENSIONS = /\.(mp3|ogg|opus|flac|wav|m4a|aac)(\?.*)?$/i;
const VIDEO_EXTENSIONS = /\.(mp4|webm|mkv|mov|m3u8)(\?.*)?$/i;

export function extractYouTubeId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    return YOUTUBE_ID_PATTERN.test(id) ? id : null;
  }

  if (
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com' ||
    host === 'www.youtube-nocookie.com'
  ) {
    const queryId = parsed.searchParams.get('v');
    if (queryId && YOUTUBE_ID_PATTERN.test(queryId)) {
      return queryId;
    }

    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2 && (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live')) {
      return YOUTUBE_ID_PATTERN.test(parts[1]) ? parts[1] : null;
    }
  }

  return null;
}

const TIKTOK_HOSTS = ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'];

/** TikTok has no reliable embeddable player: the backend resolves it with yt-dlp and relays the file. */
export function isTikTokUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return TIKTOK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

const YOUTUBE_PLAYLIST_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'];

/** `list=` id of a YouTube playlist link (auto mixes `RD…` and private `WL`/`LL` lists excluded). */
export function extractYouTubePlaylistId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!YOUTUBE_PLAYLIST_HOSTS.includes(parsed.hostname.toLowerCase())) return null;
  const id = parsed.searchParams.get('list');
  if (!id || !/^[A-Za-z0-9_-]{10,64}$/.test(id) || id.startsWith('RD')) return null;
  return id;
}

export function computeExpectedPosition(
  positionSec: number,
  isPlaying: boolean,
  updatedAtMs: number,
  nowMs: number = Date.now(),
): number {
  const basePos = Math.max(0, positionSec);
  if (!isPlaying) {
    return basePos;
  }
  const elapsedSec = Math.max(0, (nowMs - updatedAtMs) / 1000);
  return basePos + elapsedSec;
}

export function shouldCorrectDrift(
  actualSec: number,
  expectedSec: number,
  thresholdSec: number = 1.5,
): boolean {
  return Math.abs(actualSec - expectedSec) > thresholdSec;
}

export function classifyMediaUrl(rawUrl: string): MediaClassification {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { kind: 'unsupported', youtubeId: null };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'unsupported', youtubeId: null };
  }

  const youtubeId = extractYouTubeId(rawUrl);
  if (youtubeId) {
    return { kind: 'youtube', youtubeId };
  }

  if (isTikTokUrl(rawUrl)) {
    return { kind: 'tiktok', youtubeId: null };
  }

  if (AUDIO_EXTENSIONS.test(parsed.pathname)) {
    return { kind: 'audio', youtubeId: null };
  }

  if (VIDEO_EXTENSIONS.test(parsed.pathname)) {
    return { kind: 'video', youtubeId: null };
  }

  return { kind: 'video', youtubeId: null };
}

export function formatTimeSec(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/** Enlace a una lista o álbum de Spotify (solo open.spotify.com). */
export function isSpotifyListUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname.toLowerCase() !== 'open.spotify.com') return false;
    return /\/(playlist|album)\/[A-Za-z0-9]{22}/.test(u.pathname);
  } catch {
    return false;
  }
}
