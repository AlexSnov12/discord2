import type { AppConfig } from './config.js';
import type { DB } from './db.js';
import { pickBest, searchYouTube } from './trackMatch.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Resolver {
  /** Starts (or continues) resolving pending tracks; safe to call any time. */
  kick(): void;
  /** Resolves when no resolution is running. */
  idle(): Promise<void>;
}

/**
 * Background worker that turns pending Spotify/pasted tracks into YouTube
 * videos, one search at a time with `config.ytSearchGapMs` between searches so
 * yt-dlp is never flooded. Results persist in saved_playlist_items, so opening
 * a list never searches again.
 */
export function createResolver(db: DB, config: AppConfig): Resolver {
  const next = db.prepare(
    "SELECT id, source_artist AS artist, source_title AS title, source_duration_sec AS durationSec FROM saved_playlist_items WHERE status = 'pending' ORDER BY id LIMIT 1",
  );
  const resolve = db.prepare(
    "UPDATE saved_playlist_items SET url = ?, title = ?, channel = ?, duration_sec = ?, thumbnail = ?, status = ? WHERE id = ? AND status = 'pending'",
  );
  const fail = db.prepare("UPDATE saved_playlist_items SET status = 'unresolved' WHERE id = ? AND status = 'pending'");
  let running: Promise<void> | null = null;

  async function loop(): Promise<void> {
    for (;;) {
      const row = next.get() as { id: number; artist: string | null; title: string; durationSec: number | null } | undefined;
      if (!row) return;
      const wanted = { artist: row.artist ?? '', title: row.title, durationSec: row.durationSec };
      const candidates = await searchYouTube(config, `${wanted.artist} ${wanted.title}`.trim());
      const best = candidates ? pickBest(wanted, candidates) : null;
      if (best) {
        const c = best.candidate;
        resolve.run(c.url, c.title, c.channel, c.durationSec, c.thumbnail, best.doubtful ? 'doubtful' : 'ok', row.id);
      } else {
        fail.run(row.id);
      }
      if (config.ytSearchGapMs > 0) await sleep(config.ytSearchGapMs);
    }
  }

  const kick = () => {
    if (running) return;
    running = loop()
      .catch(() => undefined)
      .finally(() => {
        running = null;
        // A track may have been queued while the loop was finishing.
        // The database may already be closed (shutdown); that must not become an unhandled rejection.
        try {
          if (next.get()) kick();
        } catch {
          /* closed database: nothing left to resolve */
        }
      });
  };
  return { kick, idle: async () => { while (running) await running; } };
}
