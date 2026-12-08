'use strict';

/**
 * Automatic desktop updates via `electron-updater` (generic HTTP feed at `<serverOrigin>/download`).
 *
 * Only active in packaged builds (`app.isPackaged`). Downloads updates silently in the background
 * and asks the user whether to restart immediately or install on quit (`autoInstallOnAppQuit`).
 */

const { FALLBACK_APP_NAME } = require('./brand');

const CHECK_COOLDOWN_MS = 15 * 60 * 1000;

function createUpdater({
  app,
  dialog,
  getMainWindow,
  autoUpdater,
  getAppName = () => FALLBACK_APP_NAME,
  cooldownMs = CHECK_COOLDOWN_MS,
  now = () => Date.now(),
}) {
  let initialized = false;
  let lastCheckAt = 0;
  let checking = false;
  let interactiveCheck = false;
  let promptShownForVersion = null;
  let currentFeedUrl = null;

  function isActive() {
    return Boolean(app && app.isPackaged && autoUpdater);
  }

  function init() {
    if (initialized || !isActive()) return;
    initialized = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-not-available', () => {
      checking = false;
      if (interactiveCheck) {
        interactiveCheck = false;
        void showInfo('Sin actualizaciones', `Ya tienes la última versión de ${getAppName()}.`);
      }
    });

    autoUpdater.on('error', (err) => {
      checking = false;
      const msg = err && err.message ? err.message : String(err);
      console.warn(`[updater] ${msg}`);
      if (interactiveCheck) {
        interactiveCheck = false;
        void showInfo('Error al buscar actualizaciones', msg);
      }
    });

    autoUpdater.on('update-downloaded', (info) => {
      checking = false;
      interactiveCheck = false;
      const version = info && info.version ? String(info.version) : 'nueva';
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
    if (!isActive()) return Promise.resolve(false);
    init();
    if (checking) return Promise.resolve(false);
    if (!interactive && now() - lastCheckAt < cooldownMs) return Promise.resolve(false);

    checking = true;
    interactiveCheck = interactive;
    lastCheckAt = now();
    return Promise.resolve(autoUpdater.checkForUpdates())
      .then(() => true)
      .catch((err) => {
        checking = false;
        interactiveCheck = false;
        console.warn(`[updater] check failed: ${err && err.message ? err.message : err}`);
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
  };
}

module.exports = { createUpdater };
