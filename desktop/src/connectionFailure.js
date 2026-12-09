'use strict';

/**
 * When the server cannot be reached the window used to stay black (Electron shows nothing for a
 * failed main-frame load). These pure rules decide when to swap in the local page
 * `ui/index.html?offline=<server>` («No se puede conectar al servidor», Reintentar / Cambiar
 * servidor) instead.
 */

/** A main-frame navigation that has not committed by then is treated as «server not answering». */
const LOAD_TIMEOUT_MS = 20_000;
const ERR_ABORTED = -3;

function isHttpsUrl(url) {
  try {
    return new URL(String(url)).protocol === 'https:';
  } catch {
    return false;
  }
}

/** `did-fail-load` of the remote server's main frame (not a user/redirect abort, not the setup page). */
function isConnectionFailure({ errorCode, isMainFrame, url }) {
  return Boolean(isMainFrame) && errorCode !== ERR_ABORTED && isHttpsUrl(url);
}

/** The proxy answered but the app behind it is down (Caddy → 502, 503, 504). */
function isServerDownStatus(code) {
  return code === 502 || code === 503 || code === 504;
}

/** Short Spanish reason for the offline page, from a Chromium net error. */
function describeLoadError(errorCode, errorDescription = '') {
  const code = Number(errorCode);
  if (code === -105 || code === -137) return 'No se encuentra la dirección (DNS).';
  if (code === -102) return 'El servidor rechazó la conexión.';
  if (code === -7 || code === -118) return 'Tiempo de espera agotado.';
  if (code === -106) return 'Este equipo no tiene conexión a Internet.';
  if (code === -100 || code === -101 || code === -109) return 'Se cortó la conexión con el servidor.';
  if (code <= -200 && code > -300) return 'El certificado HTTPS del servidor no es válido.';
  return errorDescription ? `Error de red: ${errorDescription}` : 'Error de red.';
}

module.exports = {
  LOAD_TIMEOUT_MS,
  isHttpsUrl,
  isConnectionFailure,
  isServerDownStatus,
  describeLoadError,
};
