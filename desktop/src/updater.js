'use strict';

/**
 * Automatic desktop updates via `electron-updater` (generic HTTP feed at `<serverOrigin>/download`).
 *
 * Only active in packaged builds (`app.isPackaged`). Downloads updates in the background and asks
 * the user whether to restart immediately or install on quit (`autoInstallOnAppQuit`).
 *
 * While it works it gives signs of life (2.5.1): «Buscando actualizaciones…» / «Descargando la
 * versión X… 42 %» through `onStatus` (tray tooltip), `onProgress` (taskbar progress bar, 0–1 or
 * `null` to clear) and `notify` (a system notification when a download starts). Everything is
 * cleared when the check ends, the update is downloaded or an error happens.
 */

const { FALLBACK_APP_NAME } = require('./brand');

const CHECK_COOLDOWN_MS = 15 * 60 * 1000;

/** Text for the tray tooltip / status: `null` when idle. Pure, exported for tests. */
function describeUpdaterStatus(state) {
  if (!state) return null;
  if (state.phase === 'checking') return 'Buscando actualizaciones…';
  if (state.phase === 'downloading') {
    const v = state.version ? `la versión ${state.version}` : 'la actualización';
    const pct = Number.isFinite(state.percent) ? ` ${Math.floor(state.percent)} %` : '';
    return `Descargando ${v}…${pct}`;
  }
  if (state.phase === 'ready') {
    return state.version ? `Versión ${state.version} lista para instalar` : 'Actualización lista para instalar';
  }
  return null;
}

function clampPercent(p) {
  if (p === null || p === undefined || p === '') return null;
  const n = Number(p);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, n));
}

function createUpdater({
  app,
  dialog,
  getMainWindow,
  autoUpdater,
  getAppName = () => FALLBACK_APP_NAME,
  cooldownMs = CHECK_COOLDOWN_MS,
  now = () => Date.now(),
  onStatus = () => {},
  onProgress = () => {},
  notify = () => {},
  log = (msg) => console.warn(msg),
}) {
  let initialized = false;
  let lastCheckAt = 0;
  let checking = false;
  let interactiveCheck = false;
  let promptShownForVersion = null;
  let currentFeedUrl = null;
  /** { phase: 'checking'|'downloading'|'ready', version?, percent? } or null when idle. */
  let state = null;
  let notifiedVersion = null;

  function isActive() {
    return Boolean(app && app.isPackaged && autoUpdater);
  }

  function safe(fn, ...args) {
    try {
      fn(...args);
    } catch (err) {
      log(`[updater] ui callback failed: ${err && err.message ? err.message : err}`);
    }
  }

  function setState(next) {
    state = next;
    safe(onStatus, describeUpdaterStatus(state));
    if (state && state.phase === 'downloading') {
      const pct = clampPercent(state.percent);
      // Indeterminate bar (Windows: «2» = INDETERMINATE) until the first progress event.
      safe(onProgress, pct === null ? 'indeterminate' : pct / 100);
    } else {
      safe(onProgress, null);
    }
  }

  function getStatus() {
    return state ? { ...state, text: describeUpdaterStatus(state) } : null;
  }

  function init() {
    if (initialized || !isActive()) return;
    initialized = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      // A download already in progress keeps its own status.
      if (!state || state.phase === 'checking') setState({ phase: 'checking' });
    });

    autoUpdater.on('update-available', (info) => {
      const version = info && info.version ? String(info.version) : null;
      setState({ phase: 'downloading', version, percent: null });
      log(`[updater] update available: ${version || '?'} — downloading`);
      if (notifiedVersion !== version) {
        notifiedVersion = version;
        safe(
          notify,
          'Actualización disponible',
          version
            ? `Descargando la versión ${version} de ${getAppName()}…`
            : `Descargando una nueva versión de ${getAppName()}…`,
        );
      }
    });

    autoUpdater.on('download-progress', (progress) => {
      const percent = clampPercent(progress && progress.percent);
      const version = state && state.version ? state.version : null;
      setState({ phase: 'downloading', version, percent });
    });

    autoUpdater.on('update-not-available', () => {
      checking = false;
      setState(null);
      if (interactiveCheck) {
        interactiveCheck = false;
        void showInfo('Sin actualizaciones', `Ya tienes la última versión de ${getAppName()}.`);
      }
    });

    autoUpdater.on('error', (err) => {
      checking = false;
      setState(null);
      const msg = err && err.message ? err.message : String(err);
      log(`[updater] ${msg}`);
      if (interactiveCheck) {
        interactiveCheck = false;
        void showInfo('Error al buscar actualizaciones', msg);
      }
    });

    autoUpdater.on('update-downloaded', (info) => {
      checking = false;
      interactiveCheck = false;
      const version = info && info.version ? String(info.version) : 'nueva';
      // The bar and the «Descargando…» tooltip go away; the dialog takes over.
      setState(null);
      if (promptShownForVersion === version) return;
      promptShownForVersion = version;

      const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
      const opts = {
        type: 'info',
        buttons: ['Reiniciar ahora', 'Más tarde'],
        defaultId: 0,
        cancelId: 1,
        title: 'Actualización lista',
        message: `Se descargó ${getAppName()} v${version}.`,
        detail: '¿Quieres reiniciar ahora para instalar la actualización? Si eliges Más tarde, se instalará al cerrar la app.',
      };
      const promise = win && !win.isDestroyed()
        ? dialog.showMessageBox(win, opts)
        : dialog.showMessageBox(opts);
      void promise.then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      });
    });
  }

  function showInfo(title, message) {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    const opts = { type: 'info', buttons: ['Aceptar'], title, message };
    return win && !win.isDestroyed()
      ? dialog.showMessageBox(win, opts)
      : dialog.showMessageBox(opts);
  }

  function checkNow({ interactive = false } = {}) {
    if (!isActive()) {
      if (interactive && app && !app.isPackaged && dialog) {
        void showInfo('Actualizaciones', 'Las actualizaciones automáticas solo funcionan en la app instalada.');
      }
      return Promise.resolve(false);
    }
    init();
    if (checking) {
      // A background check or download is already running (e.g. the one started when the
      // server page loaded): answer the click instead of ignoring it.
      if (interactive) {
        if (state && state.phase === 'downloading') {
          void showInfo('Actualización en curso', describeUpdaterStatus(state));
        } else {
          interactiveCheck = true; // its result («ya tienes la última» / error) will be shown
        }
      }
      return Promise.resolve(false);
    }
    if (!interactive && now() - lastCheckAt < cooldownMs) return Promise.resolve(false);

    checking = true;
    interactiveCheck = interactive;
    lastCheckAt = now();
    if (interactive) setState({ phase: 'checking' });
    let pending;
    try {
      pending = Promise.resolve(autoUpdater.checkForUpdates());
    } catch (err) {
      pending = Promise.reject(err);
    }
    return pending
      .then((result) => {
        // electron-updater resolves with null when updates are disabled (dev / no feed): no
        // event will follow, so do not stay «Buscando…» forever.
        if (result === null && checking && (!state || state.phase === 'checking')) {
          checking = false;
          setState(null);
          if (interactiveCheck) {
            interactiveCheck = false;
            void showInfo('Sin actualizaciones', `Ya tienes la última versión de ${getAppName()}.`);
          }
        }
        return true;
      })
      .catch((err) => {
        checking = false;
        setState(null);
        const msg = err && err.message ? err.message : String(err);
        log(`[updater] check failed: ${msg}`);
        if (interactiveCheck) {
          interactiveCheck = false;
          void showInfo('Error al buscar actualizaciones', msg);
        }
        return false;
      });
  }

  function setServerOrigin(origin) {
    if (!isActive() || !origin || !origin.startsWith('https://')) return;
    init();
    const feedUrl = `${origin.replace(/\/+$/, '')}/download`;
    if (feedUrl !== currentFeedUrl) {
      currentFeedUrl = feedUrl;
      autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
    }
    void checkNow({ interactive: false });
  }

  return {
    init,
    setServerOrigin,
    checkNow,
    getStatus,
  };
}

module.exports = { createUpdater, describeUpdaterStatus };
