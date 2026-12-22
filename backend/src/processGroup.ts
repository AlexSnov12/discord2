import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

/**
 * Child processes such as yt-dlp start their own helpers (ffmpeg for `--download-sections` and
 * merges). Killing only the direct child leaves those running as orphans, still using CPU and the
 * network. So every child starts as the leader of its own process group (POSIX) and is killed
 * together with everything it started.
 */
const GROUPS = process.platform !== 'win32';

/** `spawn` with the child as the leader of a new process group (on POSIX). */
export function spawnGroup(command: string, args: readonly string[], options: SpawnOptions = {}): ChildProcess {
  return spawn(command, args, { ...options, ...(GROUPS ? { detached: true } : {}) });
}

/**
 * Sends `signal` to the child's whole process group (the child and its descendants). Safe to call
 * more than once and after the child exited (a gone group is ignored).
 */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (GROUPS) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // ESRCH: the group is gone already. Fall through for the leader, in case it is not.
    }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      /* already exiting */
    }
  }
}
