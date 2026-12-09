'use strict';

/**
 * Restart from inside an AppImage.
 *
 * `app.relaunch()` does not work there: Electron's relauncher helper runs from the
 * /tmp/.mount_* squashfs, which the AppImage runtime unmounts as soon as this process exits, so
 * the helper dies and nothing comes back. Instead a detached `/bin/sh` (outside the mount) waits
 * for this process to be gone (so the single-instance lock is free) and then starts the image
 * file again. Used for the overlay's XWayland restart and after installing an update, where the
 * image to start may be a new file (`appimage-filename-updated`).
 */

const SCRIPT = 'pid=$0; img=$1; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; exec "$img" "$@"';

/** `[command, argv]` for the helper shell. Pure, exported for tests. */
function appImageRelaunchCommand({ pid, appImage, args = [] }) {
  if (!appImage || typeof appImage !== 'string') throw new Error('no AppImage to relaunch');
  return ['/bin/sh', ['-c', SCRIPT, String(pid), appImage, ...args.map(String)]];
}

/** Starts the helper detached; returns its pid (or undefined). */
function relaunchAppImage({ spawn, pid = process.pid, appImage, args = [], env = process.env }) {
  const [cmd, argv] = appImageRelaunchCommand({ pid, appImage, args });
  const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', env });
  child.unref();
  return child.pid;
}

module.exports = { appImageRelaunchCommand, relaunchAppImage };
