'use strict';

/** Preferred and minimum size of the main window (DIP). */
const PREFERRED = { width: 1280, height: 800 };
const MINIMUM = { width: 940, height: 560 };
/** Share of the work area the first window may take, so it never starts off screen. */
const MAX_SHARE = 0.92;

/**
 * Size for the main window on a display whose work area (DIP, without taskbar/panels) is
 * `workArea`. A 1366×768 laptop at 100 % has ~1366×728: 1280×800 would hang off the bottom; at
 * 150 % the 940 px minimum would not even fit. Pure, for tests.
 */
function mainWindowSize(workArea) {
  const w = Number(workArea && workArea.width);
  const h = Number(workArea && workArea.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { ...PREFERRED, minWidth: MINIMUM.width, minHeight: MINIMUM.height };
  }
  const width = Math.min(PREFERRED.width, Math.floor(w * MAX_SHARE));
  const height = Math.min(PREFERRED.height, Math.floor(h * MAX_SHARE));
  return {
    width,
    height,
    minWidth: Math.min(MINIMUM.width, width),
    minHeight: Math.min(MINIMUM.height, height),
  };
}

module.exports = { mainWindowSize, PREFERRED, MINIMUM };
