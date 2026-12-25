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

/** Host name (lower case, no port, no brackets) of a URL, or null. */
function hostnameOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/**
 * LiveKit hosts the engine may join for this server: the server's own host and the host of the
 * LiveKit URL the server announces in `GET /api/server` (`livekitUrl`), which may be another of
 * its domains (e.g. the direct address while the public one is behind a CDN).
 * @returns {Set<string>}
 */
function allowedLivekitHosts(serverOrigin, announcedLivekitUrl) {
  const hosts = new Set();
  for (const url of [serverOrigin, announcedLivekitUrl]) {
    const host = typeof url === 'string' && url ? hostnameOf(url) : null;
    if (host) hosts.add(host);
  }
  return hosts;
}

/**
 * Checks the LiveKit URL the page hands to the engine's `join_room`: `wss://` to one of
 * `allowedHosts` (allowedLivekitHosts), or `ws://` to this machine's loopback for development.
 * Anything else is refused, so a script in the page cannot send the microphone or the screen to
 * someone else's LiveKit.
 * @returns {{ ok: boolean, host: string | null }}
 */
function checkJoinRoomUrl(url, allowedHosts) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return { ok: false, host: null };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (u.protocol === 'ws:') return { ok: loopback, host };
  const allowed = allowedHosts instanceof Set ? allowedHosts : new Set();
  return { ok: u.protocol === 'wss:' && (allowed.has(host) || loopback), host };
}

module.exports = {
  allowedLivekitHosts,
  checkJoinRoomUrl,
  originOf,
  isSetupPage,
  classifyNavigation,
  isSafeExternalUrl,
  isTrustedServerUrl,
  isPermissionAllowed,
  ALLOWED_PERMISSIONS,
};
