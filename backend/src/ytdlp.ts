import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { AppConfig } from './config.js';

export function cookieArgs(config: AppConfig): string[] {
  return config.ytdlpCookiesPath && existsSync(config.ytdlpCookiesPath)
    ? ['--cookies', config.ytdlpCookiesPath]
    : [];
}

/**
 * Runs yt-dlp and resolves with stdout, or null on error / non-zero exit /
 * timeout / output above `maxBytes`. Never rejects.
 */
export function runYtDlp(
  config: AppConfig,
  args: string[],
  opts: { timeoutMs: number; maxBytes: number },
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(config.ytDlpPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), opts.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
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
