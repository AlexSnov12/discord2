'use strict';

/**
 * Main-process log (`desktop.log`, next to `native-client.log`). On Windows a GUI app has no
 * console, so everything the shell prints (cannot reach the server, tray unavailable, renderer
 * crashes, updater…) would be lost. `teeConsole` copies console.log/warn/error into the file and
 * returns the original functions, for output that already has its own file (the engine's).
 */

const LEVELS = ['log', 'warn', 'error'];

function formatArgs(args) {
  return args
    .map((a) => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

/** Wraps `target`'s log/warn/error so each line also goes to `writeLine`. Returns the originals. */
function teeConsole(target, writeLine) {
  const originals = {};
  for (const level of LEVELS) {
    const original = target[level].bind(target);
    originals[level] = original;
    target[level] = (...args) => {
      original(...args);
      try {
        writeLine(`${level === 'log' ? 'info' : level} ${formatArgs(args)}`);
      } catch {
        // logging must never break the app
      }
    };
  }
  return originals;
}

/** One line describing this run (versions, OS, display server, sandbox). Pure, for tests. */
function startupLine({ appVersion, versions = {}, platform, osRelease, arch, ozone, argv = [], packaged }) {
  const parts = [
    `Discord 2 desktop ${appVersion}`,
    `electron ${versions.electron || '?'}`,
    `chrome ${versions.chrome || '?'}`,
    `${platform} ${osRelease || ''} ${arch || ''}`.trim(),
  ];
  if (ozone) parts.push(`ozone ${ozone}`);
  if (argv.includes('--no-sandbox')) parts.push('NO SANDBOX');
  if (!packaged) parts.push('dev');
  return parts.join(' · ');
}

module.exports = { teeConsole, startupLine, formatArgs };
