'use strict';

/**
 * Automatic desktop updates via `electron-updater` (generic HTTP feed at `<server>/download`).
 *
 * Active in packaged Windows builds (NSIS, `latest.yml`) and, since 2.6.1, in the Linux AppImage
 * (`latest-linux.yml`), only while really running as an AppImage (`$APPIMAGE` set by its
 * runtime). electron-updater's AppImageUpdater replaces the file at `$APPIMAGE` with the new
 * image; if that file or its folder cannot be written (read-only folder, someone else's file),
 * nothing is downloaded and the user is told how to get the new version instead. After
 * «Reiniciar ahora» the new image is started by `relaunch` (a shell outside the AppImage mount,
 * `relaunch.js`), because `app.relaunch` dies with the mount. Outside an AppImage (unpacked
 * build, distro package) Linux never looks for updates and «Buscar actualizaciones…» says why.
 *
 * Provenance (2.6.0, same on Windows and Linux):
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

const fs = require('node:fs');
const path = require('node:path');

const { APP_NAME } = require('./brand');
const { SIGNATURE_FIELD, verifyInstallerFile } = require('./updateSignature');
const { UPDATE_PUBLIC_KEYS } = require('./updateKeys');

const CHECK_COOLDOWN_MS = 15 * 60 * 1000;
/** Background re-check while the app stays open (the page loads once and then never navigates). */
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000;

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

/**
 * Why the AppImage at `appImage` cannot be replaced by an update (Spanish reason), or null when it
 * can. AppImageUpdater deletes the file and moves the new one into its folder, so both the folder
 * and the file must be writable. Pure apart from `access`, exported for tests.
 */
function appImageInstallBlocker(appImage, { access = fs.accessSync } = {}) {
  if (!appImage) return 'la app no se está ejecutando como AppImage';
  if (!path.isAbsolute(appImage)) return `la ruta de la AppImage no es absoluta (${appImage})`;
  const dir = path.dirname(appImage);
  try {
    access(dir, fs.constants.W_OK);
  } catch {
    return `la carpeta ${dir} es de solo lectura para tu usuario`;
  }
  try {
    access(appImage, fs.constants.W_OK);
  } catch {
    return `no tienes permiso para modificar ${appImage}`;
  }
  return null;
}

function clampPercent(p) {
  if (p === null || p === undefined || p === '') return null;
  const n = Number(p);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, n));
}

/**
 * Adapter for `autoUpdater.logger`: debug is dropped, the rest goes to `log` with a prefix. `onLine` sees
 * each line too (the updater uses it to tell a differential download from a full one).
 */
function updaterLibLogger(log, onLine = () => {}) {
  const write = (level) => (msg) => {
    const text = `${msg && msg.stack ? msg.stack : msg}`;
    try {
      log(`[updater:lib] ${level ? `${level}: ` : ''}${text}`);
      onLine(text);
    } catch {
      // a broken log must never break the update
    }
  };
  return { info: write(''), warn: write('warn'), error: write('error'), debug: () => {} };
}

function createUpdater({
  app,
  dialog,
  getMainWindow,
  autoUpdater,
  cooldownMs = CHECK_COOLDOWN_MS,
  now = () => Date.now(),
  onStatus = () => {},
  onProgress = () => {},
  notify = () => {},
  log = (msg) => console.warn(msg),
  platform = process.platform,
  env = process.env,
  /** `({ filePath, version, signature }) => Promise<null | reason>` */
  verifyInstaller = (args) => verifyInstallerFile({ ...args, publicKeys: UPDATE_PUBLIC_KEYS }),
  /** Linux: `(appImagePath) => null | reason` (see `appImageInstallBlocker`). */
  checkAppImage = (p) => appImageInstallBlocker(p),
  /** Linux: `({ appImage }) => void`, starts `appImage` once this process has exited. */
  relaunch = () => {},
  /** True while the page is in a voice call: no «Reiniciar ahora» dialog then, only a notice. */
  isInCall = () => false,
  /** `(event, fields, level)`: diagnostic events for the server's logs (diagEvents.js). */
  report = () => {},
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
  /** Linux: why the running AppImage cannot be replaced (null = it can), from the last check. */
  let installBlocker = null;
  let blockerShownForVersion = null;
  /** Linux: new file name after an install (`appimage-filename-updated`). */
  let installedAppImage = null;
  let installing = false;
  /** Current download: when it started, whether it went differential and why it fell back. */
  let download = null;

  function emit(ev, fields, level = 'info') {
    try {
      report(ev, fields, level);
    } catch {
      // diagnostics never break the update
    }
  }

  function onLibLine(text) {
    if (!download) return;
    if (/Download block maps/i.test(text)) download.differential = true;
    const fallback = /Cannot download differentially[^:]*:\s*(.*)/i.exec(text);
    if (fallback) {
      download.differential = false;
      download.fallback = fallback[1].split('\n')[0].slice(0, 200);
      emit('differential_failed', { to: download.version, reason: download.fallback }, 'warn');
    }
  }

  function isLinuxAppImage() {
    return platform === 'linux' && Boolean(env && env.APPIMAGE);
  }

  function isActive() {
    return Boolean(app && app.isPackaged && autoUpdater && (platform === 'win32' || isLinuxAppImage()));
  }

  function currentInstallBlocker() {
    if (!isLinuxAppImage()) return null;
    try {
      return checkAppImage(env.APPIMAGE) || null;
    } catch (err) {
      return `no se pudo comprobar la AppImage (${err && err.message ? err.message : err})`;
    }
  }

  function showNotInstallable(version, reason) {
    log(`[updater] update ${version || '?'} not installable here: ${reason}`);
    if (blockerShownForVersion === version) return;
    blockerShownForVersion = version;
    const where = currentFeedUrl ? `${currentFeedUrl}/discord2.AppImage` : 'la web de tu servidor';
    void showInfo(
      'Actualización disponible',
      `Hay una versión nueva${version ? ` (${version})` : ''} de ${APP_NAME}, pero no se puede instalar sola: ${reason}.`,
      `Mueve la AppImage a una carpeta tuya donde puedas escribir (por ejemplo ~/Aplicaciones) y ábrela desde ahí para que se actualice sola, o descarga la versión nueva desde ${where}.`,
    );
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
    emit('update_blocked', { to: version, reason: String(reason).slice(0, 200) }, 'error');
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
    // Differential download (only the changed blocks), on both platforms:
    //  - Linux: the AppImage carries its blockmap (scripts/generar-latest-linux.js); an old AppImage
    //    without one (≤ 2.11) falls back to the whole file.
    //  - Windows: the old installer kept by NSIS in the updater cache plus the blockmap of the
    //    installed version, which the server keeps next to the new installer (lanzar-windows.sh).
    // Any failure falls back to the whole file, and the result is checked against the signed sha512
    // like a full download. DISCORD2_UPDATE_FULL_DOWNLOAD=1 always downloads the whole file.
    autoUpdater.disableDifferentialDownload = ['1', 'true'].includes(String(env.DISCORD2_UPDATE_FULL_DOWNLOAD || '').toLowerCase());
    // electron-updater's own messages («Download block maps…», «fallback to full download») go to
    // our log, so it is visible whether an update was differential and why not.
    autoUpdater.logger = updaterLibLogger(log, onLibLine);
    if (isLinuxAppImage()) {
      // A running «Discord2-2.6.0.AppImage» is replaced by «Discord2-2.6.1.AppImage» (versioned
      // names follow the version); an unversioned «discord2.AppImage» keeps its name.
      autoUpdater.on('appimage-filename-updated', (file) => {
        installedAppImage = file ? String(file) : null;
      });
    }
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
      if (installBlocker) {
        // Linux, AppImage not replaceable: nothing was downloaded (autoDownload off), just tell.
        checking = false;
        interactiveCheck = false;
        setState(null);
        showNotInstallable(version, installBlocker);
        return;
      }
      setState({ phase: 'downloading', version, percent: null });
      log(`[updater] update available: ${version || '?'} — downloading`);
      if (!download || download.version !== version) {
        download = { version, startedAt: now(), differential: null, fallback: null };
        emit('update_available', {
          from: app && typeof app.getVersion === 'function' ? app.getVersion() : undefined,
          to: version,
          fullOnly: Boolean(autoUpdater.disableDifferentialDownload),
        });
      }
      if (notifiedVersion !== version) {
        notifiedVersion = version;
        safe(
          notify,
          'Actualización disponible',
          version
            ? `Descargando la versión ${version} de ${APP_NAME}…`
            : `Descargando una nueva versión de ${APP_NAME}…`,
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
        void showInfo('Sin actualizaciones', `Ya tienes la última versión de ${APP_NAME}.`);
      }
    });

    autoUpdater.on('error', (err) => {
      checking = false;
      setState(null);
      const msg = err && err.message ? err.message : String(err);
      log(`[updater] ${msg}`);
      emit('update_error', { msg: msg.slice(0, 200), downloading: Boolean(download) }, 'error');
      download = null;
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
      if (download) {
        emit('update_downloaded', {
          to: version,
          secs: Math.round((now() - download.startedAt) / 1000),
          differential: download.differential === true,
          fallback: download.fallback || undefined,
        });
        download = null;
      }
      void verifyDownloaded(info && info.downloadedFile, info).then((reason) => {
        if (reason) {
          blockUpdate(version, reason);
          return;
        }
        const blocker = currentInstallBlocker();
        if (blocker) {
          showNotInstallable(version, blocker);
          return;
        }
        autoUpdater.autoInstallOnAppQuit = true;
        // electron-updater only registers its install-on-quit hook when the download finishes
        // *and* autoInstallOnAppQuit is already on; ours turns on later (after the signature
        // check), so register it now or «Más tarde» would never install.
        if (typeof autoUpdater.addQuitHandler === 'function') {
          try {
            autoUpdater.addQuitHandler();
          } catch (err) {
            log(`[updater] could not register install-on-quit: ${err && err.message ? err.message : err}`);
          }
        }
        if (promptShownForVersion === version) return;
        promptShownForVersion = version;
        if (isInCall()) {
          // A modal that restarts by default must not pop up in the middle of a call.
          notify('Actualización lista', `${APP_NAME} v${version} se instalará al cerrar la app.`);
          return;
        }

        const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
        const opts = {
          type: 'info',
          buttons: ['Reiniciar ahora', 'Más tarde'],
          defaultId: 0,
          cancelId: 1,
          title: 'Actualización lista',
          message: `Se descargó ${APP_NAME} v${version}.`,
          detail: '¿Quieres reiniciar ahora para instalar la actualización? Si eliges Más tarde, se instalará al cerrar la app.',
        };
        const promise = win && !win.isDestroyed()
          ? dialog.showMessageBox(win, opts)
          : dialog.showMessageBox(opts);
        void promise.then(({ response }) => {
          if (response === 0) installNow();
        });
      });
    });
  }

  /** «Reiniciar ahora»: install the verified update, quit and (Linux) start the new image. */
  function installNow() {
    if (!isLinuxAppImage()) {
      autoUpdater.quitAndInstall();
      return;
    }
    if (installing) return;
    installing = true;
    // Silent install without «run after»: AppImageUpdater moves the new image over $APPIMAGE and
    // runs it once with APPIMAGE_EXIT_AFTER_INSTALL (our AppRun returns at once), then quits.
    // Install errors are dispatched synchronously as 'error' events.
    let failure = null;
    const onError = (err) => {
      failure = err || new Error('error desconocido');
    };
    autoUpdater.on('error', onError);
    try {
      autoUpdater.quitAndInstall(true, false);
    } catch (err) {
      failure = err || new Error('error desconocido');
    } finally {
      autoUpdater.removeListener('error', onError);
    }
    if (failure) {
      installing = false;
      autoUpdater.autoInstallOnAppQuit = false;
      const msg = failure && failure.message ? failure.message : String(failure);
      log(`[updater] install failed: ${msg}`);
      const where = currentFeedUrl ? `${currentFeedUrl}/discord2.AppImage` : 'la web de tu servidor';
      void showInfo(
        'No se pudo instalar la actualización',
        `No se pudo reemplazar la AppImage: ${msg}.`,
        `Si la app ya no abre, descarga la versión nueva desde ${where}.`,
      );
      return;
    }
    safe(relaunch, { appImage: installedAppImage || env.APPIMAGE });
  }

  function showInfo(title, message, detail) {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    const opts = { type: 'info', buttons: ['Aceptar'], title, message };
    if (detail) opts.detail = detail;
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
          'En Linux la app solo se actualiza sola cuando se abre desde la AppImage.',
          'Esta copia no es una AppImage: descarga la última desde la web de tu servidor (…/download/discord2.AppImage) y ábrela.',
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

    // Linux: only download what can really be installed over the running AppImage.
    installBlocker = currentInstallBlocker();
    autoUpdater.autoDownload = !installBlocker;
    if (installBlocker) log(`[updater] AppImage cannot be replaced (${installBlocker}): only checking`);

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
            void showInfo('Sin actualizaciones', `Ya tienes la última versión de ${APP_NAME}.`);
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

  /**
   * Keeps looking for updates while the app stays open (tray for days): every `intervalMs` and
   * when the computer wakes up (`powerMonitor` 'resume'). Each check is a normal background one
   * (cooldown, configured server only). Returns a function that stops it.
   */
  function startPeriodicChecks({
    intervalMs = PERIODIC_CHECK_MS,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    powerMonitor = null,
  } = {}) {
    if (!isActive()) return () => {};
    const check = () => void checkNow({ interactive: false });
    const timer = setIntervalFn(check, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    if (powerMonitor && typeof powerMonitor.on === 'function') powerMonitor.on('resume', check);
    return () => {
      clearIntervalFn(timer);
      if (powerMonitor && typeof powerMonitor.removeListener === 'function') powerMonitor.removeListener('resume', check);
    };
  }

  return {
    init,
    setServer,
    checkNow,
    getStatus,
    startPeriodicChecks,
  };
}

module.exports = { createUpdater, describeUpdaterStatus, normalizeOrigin, appImageInstallBlocker, PERIODIC_CHECK_MS };
