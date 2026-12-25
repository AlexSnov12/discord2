'use strict';

/**
 * Pure rules for the in-game overlay window (no Electron imports, unit-tested with `node --test`).
 *
 * The desktop shell only provides an empty, transparent, click-through window that loads
 * `<server>/overlay`; every widget lives in the web app served by the server. Keep this file
 * (and the preload API) generic: new widgets must never need a new shell build.
 * Contract: `docs/overlay.md`.
 */

const { originOf } = require('./policy');

/** Version of the overlay preload API. Bump only on breaking or additive API changes. */
const OVERLAY_API_VERSION = 2;
const OVERLAY_PATH = '/overlay';

/** Largest relayed message (serialized JSON), so a buggy page cannot flood the IPC. */
const MAX_RELAY_BYTES = 64 * 1024;

const DEFAULT_HOTKEYS = Object.freeze({
  toggle: 'Alt+Shift+O',
  interact: 'Alt+Shift+I',
});

const DEFAULT_OVERLAY_SETTINGS = Object.freeze({
  enabled: false,
  /** Electron display id (number) or null for the primary display. */
  displayId: null,
  hotkeys: DEFAULT_HOTKEYS,
});

function overlayUrlFor(serverOrigin) {
  if (!serverOrigin || !String(serverOrigin).startsWith('https://')) return null;
  return `${serverOrigin}${OVERLAY_PATH}`;
}

/** True when `url` is the overlay page of the trusted HTTPS server (query/hash allowed). */
function isOverlayUrl(url, serverOrigin) {
  if (!serverOrigin || !String(serverOrigin).startsWith('https://')) return false;
  if (originOf(url) !== serverOrigin) return false;
  try {
    return new URL(String(url)).pathname === OVERLAY_PATH;
  } catch {
    return false;
  }
}

const MODIFIERS = new Set([
  'Command', 'Cmd', 'Control', 'Ctrl', 'CommandOrControl', 'CmdOrCtrl', 'Alt', 'Option',
  'AltGr', 'Shift', 'Super', 'Meta',
]);
const KEY_RE = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|[`~!@#$%^&*()\-_=+[\]{}\\|;:'",.<>/?]|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc|num[0-9]|numadd|numsub|nummult|numdiv|numdec)$/;

/**
 * Normalizes an Electron accelerator. A global shortcut needs at least one modifier other than
 * Shift (Ctrl, Alt, Super…) unless it is a function key: a plain key or `Shift+<key>` would take
 * an ordinary key (a capital letter) from every other app, and let the page learn when it is
 * pressed. Returns `null` if invalid; an empty string means "no shortcut".
 */
function normalizeAccelerator(value) {
  if (value === '' || value === null) return '';
  if (typeof value !== 'string' || value.length > 64) return null;
  const parts = value.split('+').map((p) => p.trim());
  if (parts.some((p) => p === '')) return null;
  const key = parts.pop();
  const normalizedKey = key.length === 1 ? key.toUpperCase() : key;
  if (!KEY_RE.test(normalizedKey)) return null;
  if (!parts.every((p) => MODIFIERS.has(p))) return null;
  if (new Set(parts).size !== parts.length) return null;
  if (!parts.some((p) => p !== 'Shift') && !/^F\d+$/.test(normalizedKey)) return null;
  return [...parts, normalizedKey].join('+');
}

/** Parses the persisted `overlay.json`, falling back to defaults field by field. */
function parseOverlaySettings(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const hotkeys = obj.hotkeys && typeof obj.hotkeys === 'object' ? obj.hotkeys : {};
  const hk = (name) => {
    const v = normalizeAccelerator(hotkeys[name]);
    return v === null ? DEFAULT_HOTKEYS[name] : v;
  };
  return {
    enabled: obj.enabled === true,
    displayId: Number.isSafeInteger(obj.displayId) ? obj.displayId : null,
    hotkeys: { toggle: hk('toggle'), interact: hk('interact') },
  };
}

/**
 * Desktop session kind on Linux: `gamescope` (Steam Deck game mode), `wayland`, `x11` or
 * `null` (unknown / not Linux).
 */
function detectLinuxSession(env = {}, platform = 'linux') {
  if (platform !== 'linux') return null;
  if (env.GAMESCOPE_WAYLAND_DISPLAY) return 'gamescope';
  if (String(env.XDG_CURRENT_DESKTOP || '').toLowerCase() === 'gamescope') return 'gamescope';
  if (env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY) return 'wayland';
  if (env.XDG_SESSION_TYPE === 'x11' || env.DISPLAY) return 'x11';
  return null;
}

function isKdeSession(env = {}) {
  return /kde|plasma/i.test(`${env.XDG_CURRENT_DESKTOP || ''}:${env.KDE_FULL_SESSION || ''}:${env.DESKTOP_SESSION || ''}`);
}

const X11_FLAG = '--ozone-platform=x11';

/**
 * Display server Chromium is really using on Linux. With the default `auto` hint it picks
 * Wayland whenever `WAYLAND_DISPLAY` is set; `--ozone-platform=x11` on the *command line*
 * forces XWayland (appending the switch from JS is too late: Chromium ignores it).
 */
function runningOzoneFor({ platform, env = {}, argv = [] }) {
  if (platform !== 'linux') return null;
  if (argv.some((a) => a === X11_FLAG || a === '--ozone-platform=X11')) return 'x11';
  if (argv.some((a) => a === '--ozone-platform=wayland')) return 'wayland';
  return env.WAYLAND_DISPLAY ? 'wayland' : 'x11';
}

/**
 * Wayland has no protocol for always-on-top / free positioning that Electron supports, so on
 * Linux the overlay runs the whole app through XWayland while it is enabled.
 */
function shouldForceX11({ platform, env, settings }) {
  if (platform !== 'linux' || !settings || settings.enabled !== true) return false;
  if (env && env.DISCORD2_OVERLAY_NO_X11 === '1') return false;
  return Boolean(env && env.WAYLAND_DISPLAY);
}

/** Arguments for a relaunch with (or without) the XWayland flag; other args are kept. */
function argsWithOzone(args, x11) {
  const rest = args.filter((a) => !/^--ozone-platform=/i.test(a));
  return x11 ? [...rest, X11_FLAG] : rest;
}

/**
 * Extra X11 properties for the overlay window, applied with `xprop` before it is mapped.
 *
 * On X11/XWayland Electron creates a `focusable: false` window as *override-redirect*: the
 * window manager does not manage it and KWin (KDE, Steam Deck desktop mode) stacks it above
 * every managed window, the active fullscreen game included — no window-type tricks needed.
 * gamescope (Steam Deck game mode) only composites the focused app plus windows that carry
 * `GAMESCOPE_EXTERNAL_OVERLAY` (what MangoHud's mangoapp uses).
 * Returns argument lists for `xprop -id <xid> …`.
 */
function x11OverlayProps({ gamescope }) {
  if (!gamescope) return [];
  return [['-f', 'GAMESCOPE_EXTERNAL_OVERLAY', '32c', '-set', 'GAMESCOPE_EXTERNAL_OVERLAY', '1']];
}

/** X11 window id from `BrowserWindow.getMediaSourceId()` (`window:<xid>:<n>`). */
function xidFromMediaSourceId(id) {
  const m = /^window:(\d+):/.exec(String(id || ''));
  if (!m) return null;
  const xid = Number(m[1]);
  return Number.isSafeInteger(xid) && xid > 0 ? xid : null;
}

/**
 * What the overlay can do here, for the web settings page.
 * `overFullscreen`: 'yes' | 'borderless' (only windowed / borderless fullscreen) | 'maybe' | 'no'.
 */
function overlayCapabilities({ platform, env, ozone, xprop }) {
  if (platform === 'win32') {
    return { supported: true, overFullscreen: 'borderless', clickThrough: true, needsRestart: false, notes: [] };
  }
  if (platform === 'darwin') {
    return { supported: true, overFullscreen: 'borderless', clickThrough: true, needsRestart: false, notes: [] };
  }
  if (platform !== 'linux') {
    return { supported: false, overFullscreen: 'no', clickThrough: false, needsRestart: false, notes: [] };
  }
  const sessionKind = detectLinuxSession(env, platform);
  const notes = [];
  if (ozone === 'wayland') {
    return {
      supported: false,
      overFullscreen: 'no',
      clickThrough: false,
      needsRestart: true,
      session: sessionKind,
      notes: ['wayland-needs-xwayland'],
    };
  }
  const kde = isKdeSession(env);
  const gamescope = sessionKind === 'gamescope';
  if (gamescope) notes.push('gamescope-experimental');
  if (gamescope && !xprop) notes.push('xprop-missing');
  // Override-redirect windows sit above fullscreen ones in KWin; other X11 WMs may differ.
  let overFullscreen = kde ? 'yes' : 'maybe';
  if (gamescope) overFullscreen = xprop ? 'maybe' : 'no';
  return { supported: true, overFullscreen, clickThrough: true, needsRestart: false, session: sessionKind, kde, notes };
}

/**
 * Validates a message relayed between the main window and the overlay. It must be a plain JSON
 * object with a short string `type`; returns a fresh deep copy or `null`.
 */
function sanitizeRelayMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.type !== 'string' || msg.type.length === 0 || msg.type.length > 64) return null;
  let json;
  try {
    json = JSON.stringify(msg);
  } catch {
    return null;
  }
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > MAX_RELAY_BYTES) return null;
  return JSON.parse(json);
}

/** Minimal, serializable display description for the web. */
function describeDisplay(display, primaryId) {
  const b = display.bounds || { x: 0, y: 0, width: 0, height: 0 };
  return {
    id: display.id,
    label: display.label || `${b.width}×${b.height}`,
    primary: display.id === primaryId,
    bounds: { x: b.x, y: b.y, width: b.width, height: b.height },
    scaleFactor: display.scaleFactor || 1,
  };
}

module.exports = {
  OVERLAY_API_VERSION,
  OVERLAY_PATH,
  MAX_RELAY_BYTES,
  DEFAULT_HOTKEYS,
  DEFAULT_OVERLAY_SETTINGS,
  overlayUrlFor,
  isOverlayUrl,
  normalizeAccelerator,
  parseOverlaySettings,
  detectLinuxSession,
  isKdeSession,
  runningOzoneFor,
  shouldForceX11,
  argsWithOzone,
  X11_FLAG,
  x11OverlayProps,
  xidFromMediaSourceId,
  overlayCapabilities,
  sanitizeRelayMessage,
  describeDisplay,
};
