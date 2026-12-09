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
 *
 * The helper first closes every inherited descriptor above stderr. The AppImage runtime keeps its
 * squashfs mounted while anyone holds its «keepalive» pipe (fd 3 of the app), and libuv passes
 * such non-CLOEXEC descriptors on to children: without this, the restarted app would keep the
 * *old* image mounted (and its FUSE process alive) until it quits.
 */

const fs = require('node:fs');

// bash can close any fd number; dash (Ubuntu's /bin/sh) only understands 0-9 in redirections,
// and `exec 46<&-` there would try to run a command «46» and kill the shell.
const SCRIPT = [
  'pid=$0; img=$1; shift',
  'for f in /proc/$$/fd/*; do n=${f##*/}',
  '  case $n in 0|1|2) ;; [3-9]) eval "exec $n<&-" ;; *) [ -n "${BASH_VERSION:-}" ] && eval "exec $n<&-" ;; esac',
  'done 2>/dev/null',
  'while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done',
  'exec "$img" "$@"',
].join('\n');

function pickShell(exists = fs.existsSync) {
  return exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

/** `[command, argv]` for the helper shell. Pure apart from `exists`, exported for tests. */
function appImageRelaunchCommand({ pid, appImage, args = [], exists }) {
  if (!appImage || typeof appImage !== 'string') throw new Error('no AppImage to relaunch');
  return [pickShell(exists), ['-c', SCRIPT, String(pid), appImage, ...args.map(String)]];
}

/** Starts the helper detached; returns its pid (or undefined). */
function relaunchAppImage({ spawn, pid = process.pid, appImage, args = [], env = process.env, exists }) {
  const [cmd, argv] = appImageRelaunchCommand({ pid, appImage, args, exists });
  const child = spawn(cmd, argv, { detached: true, stdio: 'ignore', env });
  child.unref();
  return child.pid;
}

module.exports = { appImageRelaunchCommand, relaunchAppImage };
