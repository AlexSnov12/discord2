'use strict';

/**
 * Confirmation before the engine shares the screen on an order that did not come from a click.
 *
 * The page's own source picker ends in a click («Compartir»), so `start_screen_share` arrives
 * with transient user activation (`navigator.userActivation.isActive`, read by the preload in its
 * isolated world, where page scripts cannot fake it). Without it (a script injected into the
 * server's origin, for example) the shell asks with a native dialog that names the source, so
 * nothing is shared unnoticed. The engine's capture is unchanged: on Windows WGC still draws its
 * yellow border when the session starts.
 *
 * Linux: since 2.12 the engine keeps the portal's `restore_token` and shares the remembered screen
 * without any dialog. An order without a click is sent with `choose_source: true` instead, which
 * makes the engine forget the token so the xdg-desktop-portal picker opens: the user confirms there,
 * once (a native dialog of the shell on top would ask twice). With a click it goes through as is.
 */

/** Under the page's 65 s timeout for `start_screen_share`, so an unanswered dialog cancels first. */
const CONSENT_TIMEOUT_MS = 55_000;

/** JSON-RPC error code returned to the page when the share is not confirmed. */
const CONSENT_DENIED_CODE = -32010;

function needsConsent({ request, userGesture }) {
  if (!request || request.method !== 'start_screen_share') return false;
  return userGesture !== true;
}

/** The same order, asking the engine to open the portal picker (Linux, see above). Pure. */
function withPortalPicker(request) {
  const params = request.params && typeof request.params === 'object' ? request.params : {};
  return { ...request, params: { ...params, choose_source: true } };
}

/** Human label for the source the order asks for (`list_capture_sources` entries). Pure. */
function describeSource(sourceId, sources) {
  const id = typeof sourceId === 'string' ? sourceId : '';
  const list = Array.isArray(sources) ? sources : [];
  const found = id ? list.find((s) => s && s.id === id) : null;
  const title = found && typeof found.title === 'string' ? found.title.trim() : '';
  const short = title.length > 80 ? `${title.slice(0, 77)}…` : title;
  if (!id) return 'la pantalla principal';
  if (id.startsWith('window:')) return short ? `la ventana «${short}»` : 'una ventana';
  return short ? `la pantalla «${short}»` : 'una pantalla';
}

function deniedResponse(request, message) {
  return {
    jsonrpc: '2.0',
    id: request && request.id !== undefined ? request.id : null,
    error: { code: CONSENT_DENIED_CODE, message },
  };
}

/**
 * Returns `check(request, userGesture)` → `{ request }`, the order to forward (on Linux it may be
 * rewritten to open the portal picker), or `{ denied }`, a JSON-RPC error response to send back
 * instead. Only one confirmation is open at a time: further orders without a click while it is
 * open are refused, so a script cannot pile up dialogs.
 * - `ask(label)` resolves true only when the user accepted (dialog, timeout → false).
 * - `listSources()` resolves the engine's capture sources (for the label; failures are ignored).
 */
function createScreenShareConsent({ platform = process.platform, ask, listSources, log = () => undefined }) {
  let asking = false;
  return async function check(request, userGesture) {
    if (!needsConsent({ request, userGesture })) return { request };
    if (platform === 'linux') {
      log('[desktop] start_screen_share without a user gesture: opening the portal picker');
      return { request: withPortalPicker(request) };
    }
    if (asking) return { denied: deniedResponse(request, 'Ya hay una confirmación para compartir pantalla abierta') };
    asking = true;
    try {
      let sources = [];
      try {
        sources = (await listSources()) || [];
      } catch {
        sources = [];
      }
      const params = request.params && typeof request.params === 'object' ? request.params : {};
      const label = describeSource(params.source_id, sources);
      log(`[desktop] start_screen_share without a user gesture: asking to confirm (${label})`);
      let accepted = false;
      try {
        accepted = (await ask(label)) === true;
      } catch {
        accepted = false;
      }
      log(`[desktop] screen share ${accepted ? 'confirmed' : 'not confirmed'} by the user`);
      return accepted ? { request } : { denied: deniedResponse(request, 'Compartir pantalla cancelado') };
    } finally {
      asking = false;
    }
  };
}

module.exports = {
  CONSENT_TIMEOUT_MS,
  CONSENT_DENIED_CODE,
  createScreenShareConsent,
  describeSource,
  needsConsent,
  withPortalPicker,
};
