'use strict';

/**
 * What must survive a reinstall or an update of the desktop app (2.5.1):
 *
 *  * **userData** (`%APPDATA%\discord2-desktop` on Windows, `~/.config/discord2-desktop` on
 *    Linux): cookies (the login), Local Storage (the server picked in `ui/index.html`),
 *    `overlay.json`, `desktop-state.json` and `logs/`. Electron derives it from the `name` in the
 *    packaged `package.json` (electron-builder does NOT inject `productName` there), so it has
 *    always been `discord2-desktop`, not `Discord2` nor the visible brand «Yo y los…». We pin it
 *    explicitly so a future rename of `name`/`productName` cannot move it (and lose the login).
 *  * The NSIS uninstaller only deletes it with `deleteAppDataOnUninstall: true` (we keep it
 *    `false`) or `--delete-app-data`; updates never do.
 *  * Chromium writes cookies and Local Storage to disk lazily. The NSIS installer kills a running
 *    app (taskkill), so a fresh login could be lost: we flush both when cookies change and when
 *    the server page loads (`createStorageFlusher`).
 *  * A copy of the last server URL lives in `desktop-state.json` (main process), so the picker
 *    can still auto-connect if the file:// Local Storage was lost. It also keeps the window's
 *    bounds and the page zoom (`windowState.js`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { clampZoom, normalizeWindowBounds } = require('./windowState');

/** Folder name of userData inside appData. Never change it: it holds the login. */
const USER_DATA_DIR_NAME = 'discord2-desktop';
const STATE_FILE = 'desktop-state.json';
const FLUSH_DEBOUNCE_MS = 2000;

/** Pins `userData` to `<appData>/discord2-desktop`. Must run before anything reads userData. */
function pinUserDataPath(app, join = path.join) {
  const target = join(app.getPath('appData'), USER_DATA_DIR_NAME);
  if (app.getPath('userData') !== target) app.setPath('userData', target);
  return target;
}

/** Normalizes a saved server URL; only `https://` is accepted (see `policy.js`). */
function normalizeServerUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
  return url.origin;
}

/** Only known, valid fields survive (the file is user-writable). */
function cleanDesktopState(data) {
  return {
    serverUrl: normalizeServerUrl(data && data.serverUrl),
    window: normalizeWindowBounds(data && data.window),
    zoom: clampZoom(data && data.zoom),
  };
}

function loadDesktopState(userDataDir, readFile = fs.readFileSync) {
  try {
    return cleanDesktopState(JSON.parse(readFile(path.join(userDataDir, STATE_FILE), 'utf8')));
  } catch {
    return cleanDesktopState(null);
  }
}

function saveDesktopState(userDataDir, state, writeFile = fs.writeFileSync) {
  try {
    const clean = cleanDesktopState(state);
    writeFile(path.join(userDataDir, STATE_FILE), `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
    return true;
  } catch (err) {
    console.error(`[desktop] could not save ${STATE_FILE}: ${err && err.message ? err.message : err}`);
    return false;
  }
}

/**
 * Debounced `cookies.flushStore()` + `flushStorageData()` for an Electron session.
 * `schedule()` coalesces bursts; `flushNow()` runs immediately (before quitting).
 */
function createStorageFlusher(ses, { delayMs = FLUSH_DEBOUNCE_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  function flushNow() {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    try {
      if (typeof ses.flushStorageData === 'function') ses.flushStorageData();
    } catch {
      // best effort
    }
    try {
      const p = ses.cookies && typeof ses.cookies.flushStore === 'function' ? ses.cookies.flushStore() : null;
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // best effort
    }
  }
  function schedule() {
    if (timer) return;
    timer = setTimer(() => {
      timer = null;
      flushNow();
    }, delayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  return { schedule, flushNow };
}

module.exports = {
  USER_DATA_DIR_NAME,
  STATE_FILE,
  pinUserDataPath,
  normalizeServerUrl,
  loadDesktopState,
  saveDesktopState,
  createStorageFlusher,
};
