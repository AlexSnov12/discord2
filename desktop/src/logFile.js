'use strict';

const path = require('node:path');

/** Size at which the log is rotated to `<name>.1` (one old copy is kept). */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Append-only log file with one rotated copy. On Windows the app has no console, so the
 * native engine's output (encoder selection, `native capture stats`, `screen-share sender
 * stats`…) would otherwise be lost: it lands in `%APPDATA%\discord2-desktop\logs\native-client.log`
 * (`~/.config/discord2-desktop/logs/` on Linux).
 *
 * `dir` may be a function so `app.getPath('logs')` is only resolved on the first write.
 * Write errors are swallowed: logging must never break the app.
 * @returns {((line: string) => void) & { filePath: () => string | null }}
 */
function createRotatingLog({
  dir,
  name = 'native-client.log',
  maxBytes = DEFAULT_MAX_BYTES,
  fs = require('node:fs'),
  now = () => new Date(),
}) {
  let file = null;
  let size = 0;
  let broken = false;

  const rotate = () => {
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {
      // Nothing to rotate, or the old copy is locked: keep appending.
    }
    size = 0;
  };

  const open = () => {
    const base = typeof dir === 'function' ? dir() : dir;
    fs.mkdirSync(base, { recursive: true });
    file = path.join(base, name);
    try {
      size = fs.statSync(file).size;
    } catch {
      size = 0;
    }
    // Start each app run with a fresh file when the previous one is already large.
    if (size >= maxBytes) rotate();
  };

  const log = (line) => {
    if (broken) return;
    try {
      if (!file) open();
      const text = `${now().toISOString()} ${String(line).trimEnd()}\n`;
      if (size + Buffer.byteLength(text) > maxBytes && size > 0) rotate();
      fs.appendFileSync(file, text);
      size += Buffer.byteLength(text);
    } catch {
      broken = true;
    }
  };
  log.filePath = () => file;
  return log;
}

module.exports = { createRotatingLog, DEFAULT_MAX_BYTES };
