'use strict';

/**
 * Remembers where the main window was and how big the page was drawn (zoom), in
 * `desktop-state.json` (`persistence.js`). Pure, for tests; main.js passes the displays.
 *
 *  - `restoreBounds`: the saved bounds only if enough of them still falls on a connected display
 *    (a monitor unplugged since, a smaller resolution…); otherwise null and the window opens
 *    centred with `windowSize.js`. The size is clamped to that display's work area.
 *  - Zoom: Chromium zoom levels (0 = 100 %, each step ×1.2), clamped to MIN..MAX.
 */

/** At least this much of the window (DIP) must be on a display to reuse the saved position. */
const MIN_VISIBLE = { width: 160, height: 80 };
const ZOOM_MIN = -3; // ≈ 58 %
const ZOOM_MAX = 4; // ≈ 207 %
const ZOOM_STEP = 0.5;

function finite(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

/** `{ x, y, width, height, maximized }` from untrusted JSON, or null. */
function normalizeWindowBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y, width, height } = raw;
  if (![x, y, width, height].every(finite) || width < 200 || height < 150 || width > 20000 || height > 20000) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: raw.maximized === true,
  };
}

function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { width: Math.max(0, w), height: Math.max(0, h) };
}

/**
 * Bounds to open with, or null to use the default centred size. `displays`: `screen.getAllDisplays()`
 * (each with `workArea`). `min`: minimum window size.
 */
function restoreBounds(saved, displays, min = { width: 0, height: 0 }) {
  const b = normalizeWindowBounds(saved);
  if (!b || !Array.isArray(displays)) return null;
  let best = null;
  let bestArea = 0;
  for (const d of displays) {
    const wa = d && d.workArea;
    if (!wa || ![wa.x, wa.y, wa.width, wa.height].every(finite)) continue;
    const o = overlap(b, wa);
    if (o.width >= MIN_VISIBLE.width && o.height >= MIN_VISIBLE.height && o.width * o.height > bestArea) {
      best = wa;
      bestArea = o.width * o.height;
    }
  }
  if (!best) return null;
  const width = Math.max(Math.min(b.width, best.width), Math.min(min.width || 0, best.width));
  const height = Math.max(Math.min(b.height, best.height), Math.min(min.height || 0, best.height));
  // Keep the title bar reachable: never above the work area nor past its edges.
  const x = Math.min(Math.max(b.x, best.x), best.x + best.width - width);
  const y = Math.min(Math.max(b.y, best.y), best.y + best.height - height);
  return { x, y, width, height, maximized: b.maximized };
}

function clampZoom(level) {
  if (!finite(level)) return 0;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(level / ZOOM_STEP) * ZOOM_STEP));
}

/** Next zoom level for 'in' | 'out' | 'reset'. */
function nextZoom(current, direction) {
  if (direction === 'reset') return 0;
  const step = direction === 'in' ? ZOOM_STEP : direction === 'out' ? -ZOOM_STEP : 0;
  return clampZoom(clampZoom(current) + step);
}

module.exports = { normalizeWindowBounds, restoreBounds, clampZoom, nextZoom, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP, MIN_VISIBLE };
