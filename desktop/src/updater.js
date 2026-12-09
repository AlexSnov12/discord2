'use strict';

/**
 * Automatic desktop updates via `electron-updater` (generic HTTP feed at `<server>/download`).
 *
 * Only active in packaged Windows builds (`app.isPackaged`, NSIS). The Linux AppImage does not
 * update itself (decision of the project): there it never looks for `latest-linux.yml`.
 *
 * Provenance (2.6.0):
 *  - The feed is the server the user *configured* in the server picker, never whatever origin the
 *    window ended up on (a redirect or another site does not move the feed, and no check runs
 *    while the window shows a different origin).
 *  - Nothing is installed unless the downloaded file's sha512 + version carry a valid Ed25519
 *    signature of the project (`updateSignature.js`, `discord2Signature` in latest.yml). Until
 *    then `autoInstallOnAppQuit` stays off and the restart prompt is not shown.
 *
 * Downloads updates in the background and asks the user whether to restart immediately or
 * install on quit (`autoInstallOnAppQuit`).
 *
 * While it works it gives signs of life (2.5.1): «Buscando actualizaciones…» / «Descargando la
 * versión X… 42 %» through `onStatus` (tray tooltip), `onProgress` (taskbar progress bar, 0–1 or
 * `null` to clear) and `notify` (a system notification when a download starts). Everything is
 * cleared when the check ends, the update is downloaded or an error happens.
 */

const { FALLBACK_APP_NAME } = require('./brand');
const { SIGNATURE_FIELD, verifyInstallerFile } = require('./updateSignature');
const { UPDATE_PUBLIC_KEYS } = require('./updateKeys');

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

/** `https://host[:port]` or null (only HTTPS origins can be update feeds). */
function normalizeOrigin(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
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
  platform = process.platform,
  /** `({ filePath, version, signature }) => Promise<null | reason>` */
  verifyInstaller = (args) => verifyInstallerFile({ ...args, publicKeys: UPDATE_PUBLIC_KEYS }),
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
  /** latest.yml of the update being downloaded (carries the signature). */
  let pendingInfo = null;
  let blockedVersion = null;

  function isActive() {
    return Boolean(app && app.isPackaged && autoUpdater && platform === 'win32');
  }

  function verifyDownloaded(filePath, info) {
    const source = info || pendingInfo || {};
    return Promise.resolve()
      .then(() =>
        verifyInstaller({
          filePath,
          version: source.version ? String(source.version) : '',
          signature: source[SIGNATURE_FIELD],
        }),
      )
      .catch((err) => `error al verificar la firma (${err && err.message ? err.message : err})`);
  }

  function blockUpdate(version, reason) {
    autoUpdater.autoInstallOnAppQuit = false;
    log(`[updater] update ${version || '?'} BLOCKED: ${reason}`);
    if (blockedVersion === version) return;
    blockedVersion = version;
    void showInfo(
      'Actualización bloqueada',
      `La versión ${version || 'descargada'} no se instalará: ${reason}. Avisa al administrador del servidor.`,
    );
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
    // Turned on only after the downloaded installer passed our signature check.
    autoUpdater.autoInstallOnAppQuit = false;
    if (typeof autoUpdater.verifySignature === 'function') {
      // NSIS updater hook, run right after a download: a bad file is deleted at once. The gate in
      // `update-downloaded` below is what really protects (it also covers a cached download).
      autoUpdater.verifySignature = (tempFile) => verifyDownloaded(tempFile, pendingInfo);
    }

    autoUpdater.on('checking-for-update', () => {
      // A download already in progress keeps its own status.
      if (!state || state.phase === 'checking') setState({ phase: 'checking' });
    });

    autoUpdater.on('update-available', (info) => {
      autoUpdater.autoInstallOnAppQuit = false;
      pendingInfo = info || null;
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
      autoUpdater.autoInstallOnAppQuit = false;
      const version = info && info.version ? String(info.version) : 'nueva';
      // The bar and the «Descargando…» tooltip go away; the dialog takes over.
      setState(null);
      void verifyDownloaded(info && info.downloadedFile, info).then((reason) => {
        if (reason) {
          blockUpdate(version, reason);
          return;
        }
        autoUpdater.autoInstallOnAppQuit = true;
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
      } else if (interactive && app && dialog && platform === 'linux') {
        void showInfo(
          'Actualizaciones',
          'En Linux la app no se actualiza sola: descarga la AppImage nueva desde la web del servidor cuando haya una versión.',
        );
      }
      return Promise.resolve(false);
    }
    if (!currentFeedUrl) {
      // No server configured yet (or the window is on another origin): nothing to check against.
      if (interactive) void showInfo('Actualizaciones', 'Conéctate primero a tu servidor para buscar actualizaciones.');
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

  /**
   * `configuredOrigin`: the server the user picked (server picker / saved). `visitedOrigin`: the
   * origin the window is on now. The feed only ever comes from the configured one, and checks
   * only run while the window really shows it (not after a redirect elsewhere).
   */
  function setServer({ configuredOrigin, visitedOrigin } = {}) {
    if (!isActive()) return;
    const configured = normalizeOrigin(configuredOrigin);
    if (!configured) return;
    if (normalizeOrigin(visitedOrigin) !== configured) {
      log(`[updater] window is on ${visitedOrigin || '?'}, not on the configured server ${configured}: no update check`);
      return;
    }
    init();
    const feedUrl = `${configured}/download`;
    if (feedUrl !== currentFeedUrl) {
      currentFeedUrl = feedUrl;
      pendingInfo = null;
      autoUpdater.autoInstallOnAppQuit = false;
      autoUpdater.setFeedURL({ provider: 'generic', url: feedUrl });
    }
    void checkNow({ interactive: false });
  }

  return {
    init,
    setServer,
    checkNow,
    getStatus,
  };
}

module.exports = { createUpdater, describeUpdaterStatus, normalizeOrigin };
