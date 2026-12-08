import type { AppConfig } from './config.js';
import { cookieArgs, runYtDlp } from './ytdlp.js';

const TITLE_TIMEOUT_MS = 25_000;
const MEDIA_FILE = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm|mp4|m4v|mov|mkv)$/i;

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

/**
 * Title of a link added without one: the file name for direct media files, otherwise the
 * page title from yt-dlp (YouTube, SoundCloud, Twitch clips…). Null when it cannot tell.
 */
export async function fetchMediaTitle(config: AppConfig, url: URL): Promise<string | null> {
  const fromFile = fileTitle(url);
  if (fromFile) return fromFile;
  const out = await runYtDlp(
    config,
    ['--no-playlist', '--skip-download', '--no-warnings', '--print', 'title', ...cookieArgs(config), '--', url.href],
    { timeoutMs: TITLE_TIMEOUT_MS, maxBytes: 64 * 1024 },
  );
  const title = out?.split('\n').map((l) => l.trim()).find(Boolean);
  return title && title !== 'NA' ? title : null;
}
