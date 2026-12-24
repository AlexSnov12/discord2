'use strict';

/**
 * Keyboard shortcuts of the main window. The app has no menu bar (`Menu.setApplicationMenu(null)`),
 * so Chromium's own ones are gone; main.js handles these in `before-input-event`. Pure, for tests.
 *
 *   Ctrl + / Ctrl = / Ctrl Mayús =   zoom in        Ctrl −   zoom out      Ctrl 0   100 %
 *   F11                              full screen    Ctrl R / F5   reload    Ctrl Mayús R   reload ignoring the cache
 *
 * (Cmd instead of Ctrl on macOS.) Only on key down, never with Alt (AltGr on Spanish keyboards
 * types characters as Ctrl+Alt).
 */
function shortcutFor(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.alt) return null;
  const key = String(input.key || '');
  const code = String(input.code || '');
  const mod = platform === 'darwin' ? input.meta === true : input.control === true;
  if (key === 'F11' && !mod && !input.shift) return 'toggleFullscreen';
  if (key === 'F5' && !input.shift) return mod ? 'reloadIgnoringCache' : 'reload';
  if (!mod) return null;
  if (code === 'KeyR' || key.toLowerCase() === 'r') return input.shift ? 'reloadIgnoringCache' : 'reload';
  if (key === '+' || key === '=' || code === 'NumpadAdd') return 'zoomIn';
  if (key === '-' || code === 'NumpadSubtract') return 'zoomOut';
  if (key === '0' || code === 'Numpad0') return input.shift ? null : 'zoomReset';
  return null;
}

module.exports = { shortcutFor };
