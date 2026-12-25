'use strict';

const { originOf } = require('./policy');

/**
 * The server moved to its public address (PUBLIC_ORIGIN; backend/src/routes/server.ts, frontend
 * utils/serverMove.ts): the page navigates to `/api/server/move` on the configured server, which
 * redirects to the public origin carrying the session. When that navigation lands on another https
 * origin, that origin becomes the configured server (saved for the next launch and used as the update
 * feed). Only this deliberate move counts: any other redirect leaves the configured server alone.
 */
const MOVE_PATH = '/api/server/move';

/** True when `url` is the move route of `configuredOrigin`. */
function isServerMoveUrl(url, configuredOrigin) {
  if (!configuredOrigin) return false;
  try {
    return originOf(url) === configuredOrigin && new URL(url).pathname === MOVE_PATH;
  } catch {
    return false;
  }
}

/**
 * The new configured server after a move, or null. `moveFrom` is the configured origin when the move
 * started (null if no move is in progress); `landedUrl` is where the main frame ended up.
 */
function movedServerOrigin({ moveFrom, configuredOrigin, landedUrl }) {
  if (!moveFrom || moveFrom !== configuredOrigin) return null;
  const landed = originOf(landedUrl);
  if (!landed || !landed.startsWith('https://') || landed === configuredOrigin) return null;
  return landed;
}

/**
 * Origin the main window may trust after landing on `landedUrl` (native bridge, permissions), or
 * null: only the configured server over https. A redirect elsewhere (other than the deliberate move,
 * which updates `configuredOrigin` first) leaves the page without native features.
 */
function trustedLandingOrigin({ landedUrl, configuredOrigin }) {
  const landed = originOf(landedUrl);
  if (!landed || !landed.startsWith('https://') || landed !== configuredOrigin) return null;
  return landed;
}

module.exports = { MOVE_PATH, isServerMoveUrl, movedServerOrigin, trustedLandingOrigin };
