import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProcess } from '../src/stickerVideo.js';
import { runYtDlp } from '../src/ytdlp.js';
import { testConfig } from './helpers.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits a moment for the kernel to deliver the signal. */
async function eventuallyDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/**
 * A program that starts a helper (like yt-dlp starting ffmpeg), writes the helper's pid to
 * `pidFile` and then hangs: killing only the program would leave the helper running.
 */
function withGrandchild(dir: string): { bin: string; pidFile: string } {
  const bin = join(dir, 'with-helper.sh');
  const pidFile = join(dir, 'helper.pid');
  writeFileSync(bin, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nsleep 30\n`);
  chmodSync(bin, 0o755);
  return { bin, pidFile };
}

describe.skipIf(process.platform === 'win32')('child processes are killed with their helpers', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'd2-pgroup-'));
    dirs.push(d);
    return d;
  };

  it('runProcess kills the helper on timeout (with and without nice)', async () => {
    for (const nice of [0, 5]) {
      const { bin, pidFile } = withGrandchild(tmp());
      const res = await runProcess(bin, [], { timeoutMs: 300, nice });
      expect(res).toMatchObject({ ok: false, reason: 'timeout' });
      const helper = Number(readFileSync(pidFile, 'utf8'));
      expect(await eventuallyDead(helper)).toBe(true);
    }
  });

  it('runYtDlp kills the helper on timeout', async () => {
    const { bin, pidFile } = withGrandchild(tmp());
    const out = await runYtDlp(testConfig({ ytDlpPath: bin }), [], { timeoutMs: 300, maxBytes: 1024 });
    expect(out).toBeNull();
    const helper = Number(readFileSync(pidFile, 'utf8'));
    expect(await eventuallyDead(helper)).toBe(true);
  });
});
