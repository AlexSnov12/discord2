import type { AppConfig } from './config.js';
import { runYtDlp } from './ytdlp.js';

export interface Wanted {
  artist: string;
  title: string;
  durationSec: number | null;
}

export interface Candidate {
  url: string;
  title: string;
  channel: string | null;
  durationSec: number | null;
  thumbnail: string | null;
}

export interface Match {
  candidate: Candidate;
  score: number;
  doubtful: boolean;
}

const BAD_VERSION = /\b(live|cover|karaoke|en vivo|directo)\b/;

const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
const tokens = (s: string) => normalize(s).match(/[a-z0-9]{2,}/g) ?? [];

/**
 * Score = duration closeness (0–50) + share of the wanted words found in the
 * video title/channel (0–40) + artist-channel bonus (10) − 60 for live/cover/
 * karaoke versions the user did not ask for. Without a known duration the
 * threshold for "good match" is lower since the 50 duration points cannot apply.
 */
export function scoreCandidate(wanted: Wanted, cand: Candidate): { score: number; penalized: boolean } {
  let score = 0;
  if (wanted.durationSec !== null && cand.durationSec !== null) {
    const diff = Math.abs(wanted.durationSec - cand.durationSec);
    score += diff <= 3 ? 50 : diff <= 8 ? 30 : diff <= 15 ? 10 : diff > 30 ? -40 : 0;
  }
  const wantedTokens = tokens(`${wanted.artist} ${wanted.title}`);
  const haystack = new Set(tokens(`${cand.title} ${cand.channel ?? ''}`));
  if (wantedTokens.length > 0) {
    score += (wantedTokens.filter((t) => haystack.has(t)).length / wantedTokens.length) * 40;
  }
  const artist = normalize(wanted.artist).trim();
  if (artist && normalize(cand.channel ?? '').includes(artist.split(/\s*[,&]\s*/)[0]!)) score += 10;
  const asked = normalize(`${wanted.artist} ${wanted.title}`);
  const penalized = [...(BAD_VERSION.exec(normalize(cand.title))?.slice(1) ?? [])].some((w) => !asked.includes(w));
  if (penalized) score -= 60;
  return { score, penalized };
}

export function pickBest(wanted: Wanted, candidates: Candidate[]): Match | null {
  let best: Match | null = null;
  let bestPenalized = false;
  for (const candidate of candidates) {
    const { score, penalized } = scoreCandidate(wanted, candidate);
    if (!best || score > best.score) {
      best = { candidate, score, doubtful: false };
      bestPenalized = penalized;
    }
  }
  if (!best) return null;
  const threshold = wanted.durationSec !== null ? 60 : 35;
  best.doubtful = bestPenalized || best.score < threshold;
  return best;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Searches YouTube with yt-dlp (metadata only). null = yt-dlp failed. */
export async function searchYouTube(config: AppConfig, query: string, count = 6): Promise<Candidate[] | null> {
  const raw = await runYtDlp(config, ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch${count}:${query}`], {
    timeoutMs: 20_000,
    maxBytes: 2 * 1024 * 1024,
  });
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { entries?: Array<Record<string, any>> };
    const out: Candidate[] = [];
    for (const e of parsed.entries ?? []) {
      if (typeof e.id !== 'string' || !VIDEO_ID.test(e.id) || typeof e.title !== 'string') continue;
      const thumb = e.thumbnails?.find?.((t: { url?: unknown }) => typeof t.url === 'string')?.url;
      out.push({
        url: `https://www.youtube.com/watch?v=${e.id}`,
        title: e.title.slice(0, 200),
        channel: typeof e.channel === 'string' ? e.channel : typeof e.uploader === 'string' ? e.uploader : null,
        durationSec: typeof e.duration === 'number' ? Math.round(e.duration) : null,
        thumbnail: typeof thumb === 'string' && /^https?:\/\//.test(thumb) ? thumb : `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg`,
      });
    }
    return out;
  } catch {
    return null;
  }
}
