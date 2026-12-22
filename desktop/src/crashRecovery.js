'use strict';

/**
 * What to do when the main window's renderer dies (`render-process-gone`): out of memory on an
 * old PC, a GPU driver crash, a Chromium bug. Without this the window stays blank until someone
 * finds «Recargar página» in the tray. We reload after a short pause, but stop after a few
 * crashes in a row so a page that crashes on load does not loop forever.
 */

const RELOAD_DELAY_MS = 2000;
const MAX_RELOADS = 3;
const WINDOW_MS = 2 * 60 * 1000;

/** `{ reload: boolean, history }`. `history` = timestamps of recent automatic reloads. */
function decideRendererRecovery({ reason, history = [], now, maxReloads = MAX_RELOADS, windowMs = WINDOW_MS }) {
  // clean-exit: the renderer was closed on purpose (window closing / app quitting).
  if (reason === 'clean-exit') return { reload: false, history };
  const recent = history.filter((t) => now - t < windowMs);
  if (recent.length >= maxReloads) return { reload: false, history: recent };
  return { reload: true, history: [...recent, now] };
}

module.exports = { decideRendererRecovery, RELOAD_DELAY_MS, MAX_RELOADS };
