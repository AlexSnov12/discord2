import { existsSync } from 'node:fs';
import type { AppConfig } from './config.js';
import { createLimiter, type Limiter } from './limiter.js';
import { killGroup, spawnGroup } from './processGroup.js';

/**
 * For links that come from users: only yt-dlp's site-specific extractors, never the
 * "generic" one, which downloads any page and follows its redirects (a way to make the
 * server fetch internal addresses). Unsupported links then fail without any request.
 */
export const NO_GENERIC_EXTRACTOR = ['--use-extractors', 'default,-generic'];

/** Calls waiting for a free yt-dlp slot beyond this are refused (resolve with null). */
export const YTDLP_MAX_QUEUE = 32;

const limiters = new WeakMap<AppConfig, Limiter>();
function limiterFor(config: AppConfig): Limiter {
  let limiter = limiters.get(config);
  if (!limiter) {
    limiter = createLimiter(config.ytDlpMaxConcurrent, YTDLP_MAX_QUEUE);
    limiters.set(config, limiter);
  }
  return limiter;
}

export function cookieArgs(config: AppConfig): string[] {
  return config.ytdlpCookiesPath && existsSync(config.ytdlpCookiesPath)
    ? ['--cookies', config.ytdlpCookiesPath]
    : [];
}

/**
 * Runs yt-dlp and resolves with stdout, or null on error / non-zero exit /
 * timeout / output above `maxBytes`. Never rejects. At most `config.ytDlpMaxConcurrent`
 * processes run at once; the rest wait (the timeout starts when the process starts) and,
 * past `YTDLP_MAX_QUEUE` waiting calls, resolve with null straight away.
 */
export function runYtDlp(
  config: AppConfig,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number },
): Promise<string | null> {
  return limiterFor(config).tryRun(() => spawnYtDlp(config, args, opts), null);
}

function spawnYtDlp(
  config: AppConfig,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawnGroup(config.ytDlpPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The whole group, so a download's ffmpeg does not outlive yt-dlp.
      if (value === null || child.exitCode === null) killGroup(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs);
    child.stdout!.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > opts.maxBytes) {
        overflow = true;
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => {
      finish(code === 0 && !overflow ? Buffer.concat(chunks).toString('utf8') : null);
    });
  });
}
