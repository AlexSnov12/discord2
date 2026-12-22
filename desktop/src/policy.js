'use strict';

/**
 * Pure navigation / trust rules for the main window (kept free of Electron imports so they
 * can be unit-tested with `node --test`).
 *
 * The window loads either the bundled server-picker page (`file://…/ui/index.html`) or the
 * remote Discord 2 web UI the user chose there. Only that server's origin may use the
 * native-media IPC and receive media permissions.
 */

/** Returns the serialized origin of `url` (`https://host[:port]`) or `null`. */
function originOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

function isSetupPage(url) {
  try {
    return new URL(String(url)).protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * Decides what to do with a renderer-initiated top-level navigation.
 * @returns {'allow' | 'external' | 'deny'}
 */
function classifyNavigation({ currentUrl, targetUrl, serverOrigin }) {
  let target;
  try {
    target = new URL(String(targetUrl));
  } catch {
    return 'deny';
  }
  if (target.protocol === 'https:') {
    // From the server picker the user may go to any HTTPS server.
    if (isSetupPage(currentUrl)) return 'allow';
    if (serverOrigin && target.origin === serverOrigin) return 'allow';
    return 'external';
  }
  if (target.protocol === 'http:' || target.protocol === 'mailto:') return 'external';
  return 'deny';
}

/** URLs that may be handed to the OS (`shell.openExternal`). */
function isSafeExternalUrl(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** True when `url` belongs to the HTTPS server the user connected to. */
function isTrustedServerUrl(url, serverOrigin) {
  if (!serverOrigin) return false;
  const origin = originOf(url);
  return origin !== null && origin === serverOrigin && origin.startsWith('https://');
}

/** Permissions the remote UI (and its Neko iframe) may get without prompting. */
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'display-capture',
  'fullscreen',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'speaker-selection',
]);

/**
 * Permission rule: the top-level page must be the trusted server; the requesting frame may
 * be the page itself or an embedded frame (e.g. the Neko shared browser).
 */
function isPermissionAllowed({ permission, topLevelUrl, serverOrigin }) {
  return ALLOWED_PERMISSIONS.has(permission) && isTrustedServerUrl(topLevelUrl, serverOrigin);
}

/**
 * Checks the LiveKit URL the page hands to the engine's `join_room`. Only `wss://` (or `ws://` to
 * this machine's loopback, for development) is accepted. A host other than the server's is let
 * through but flagged (`sameHost: false`): the server announces the LiveKit URL of its main
 * domain even when the page was opened through another of its domains (e.g. DuckDNS).
 * @returns {{ ok: boolean, sameHost: boolean, host: string | null }}
 */
function checkJoinRoomUrl(url, serverOrigin) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return { ok: false, sameHost: false, host: null };
  }
  const host = u.hostname.toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  const ok = u.protocol === 'wss:' || (u.protocol === 'ws:' && loopback);
  let serverHost = null;
  try {
    serverHost = serverOrigin ? new URL(serverOrigin).hostname.toLowerCase() : null;
  } catch {
    serverHost = null;
  }
  return { ok, sameHost: Boolean(serverHost) && host === serverHost, host };
}

module.exports = {
  checkJoinRoomUrl,
  originOf,
  isSetupPage,
  classifyNavigation,
  isSafeExternalUrl,
  isTrustedServerUrl,
  isPermissionAllowed,
  ALLOWED_PERMISSIONS,
};
