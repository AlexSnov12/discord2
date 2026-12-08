'use strict';

/**
 * Discord 2 desktop shell (Electron).
 *
 * Responsibilities:
 *  * Load the bundled server picker (`ui/index.html`) and then the remote Discord 2 web UI in a
 *    Chromium window with full WebRTC (remote screen shares at full resolution, Neko browser).
 *  * Spawn the `discord2-native-client` media engine (audio + screen/system-audio capture) on
 *    startup, restart it if it crashes and kill it on quit.
 *  * System tray with Show / Hide / Reload / Change server / Quit (closing hides to tray).
 *  * `window.discord2Desktop` (preload) for desktop detection + an IPC fallback to the engine's
 *    JSON-RPC WebSocket, restricted to the server origin the user picked.
 */

const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeImage,
  session,
  shell,
} = require('electron');
const { autoUpdater } = require('electron-updater');

const { IPC, SIDECAR_NAME } = require('./config');
const { SidecarManager } = require('./sidecar');
const { NativeForwarder } = require('./nativeForwarder');
const { createLocalRtcProber } = require('./localRtc');
const { createUpdater } = require('./updater');
const { FALLBACK_APP_NAME, appNameFromTitle } = require('./brand');
const {
  classifyNavigation,
  isPermissionAllowed,
  isSafeExternalUrl,
  isTrustedServerUrl,
  originOf,
} = require('./policy');

const ROOT = path.join(__dirname, '..');
const SETUP_PAGE = path.join(ROOT, 'ui', 'index.html');
const ICON_PATH = path.join(ROOT, 'icons', 'icon.png');
const TRAY_ICON_PATH = path.join(ROOT, 'icons', 'tray.png');
/** Visible name (from the page title); internally the app is still «Discord 2». */
let visibleName = FALLBACK_APP_NAME;

// --- Chromium switches (must be set before `ready`) ----------------------------------------
// Native Wayland when available (falls back to X11), with client-side decorations.
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');

let mainWindow = null;
let tray = null;
let quitting = false;
/** Origin of the Discord 2 server currently loaded in the main window (`https://host[:port]`). */
let serverOrigin = null;

function sidecarBinaryPath() {
  if (process.env.DISCORD2_NATIVE_CLIENT) return process.env.DISCORD2_NATIVE_CLIENT;
  const exe = process.platform === 'win32' ? `${SIDECAR_NAME}.exe` : SIDECAR_NAME;
  if (app.isPackaged) return path.join(process.resourcesPath, 'bin', exe);
  return path.join(ROOT, '..', 'native-client', 'target', 'release', exe);
}

function sendToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!isTrustedServerUrl(wc.getURL(), serverOrigin)) return;
  wc.send(channel, payload);
}

const sidecar = new SidecarManager({
  binaryPath: sidecarBinaryPath(),
  onGiveUp: () =>
    sendToRenderer(IPC.nativeEvent, {
      event: 'error',
      data: { message: 'El cliente nativo de medios se ha detenido' },
    }),
});

const forwarder = new NativeForwarder({
  onEvent: (payload) => sendToRenderer(IPC.nativeEvent, payload),
});

const updater = createUpdater({
  app,
  dialog,
  getMainWindow: () => mainWindow,
  autoUpdater,
  getAppName: () => visibleName,
});

// --- Window ---------------------------------------------------------------------------------

function showMain() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMain() {
  if (!mainWindow) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) mainWindow.hide();
  else showMain();
}

function openServerSetup() {
  if (!mainWindow) return;
  serverOrigin = null;
  forwarder.close();
  void mainWindow.loadFile(SETUP_PAGE, { query: { setup: '1' } });
  showMain();
}

/** Only the trusted server's top frame may use the desktop IPC. */
function isTrustedSender(event) {
  const frame = event.senderFrame;
  if (!mainWindow || event.sender !== mainWindow.webContents || !frame) return false;
  if (frame !== mainWindow.webContents.mainFrame) return false;
  return isTrustedServerUrl(frame.url, serverOrigin);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: FALLBACK_APP_NAME,
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 560,
    center: true,
    show: false,
    backgroundColor: '#1e1f22',
    icon: ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
      // Remote video/audio and the Neko shared browser must start without a click.
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);

  const wc = mainWindow.webContents;
  mainWindow.once('ready-to-show', () => mainWindow && mainWindow.show());
  // The window title follows the page's document.title («Yo y los X — …», set from the
  // server's brand, live); the tray tooltip and updater dialogs use just the name.
  mainWindow.on('page-title-updated', (_event, title) => {
    visibleName = appNameFromTitle(title);
    if (tray) tray.setToolTip(visibleName);
  });

  wc.on('will-navigate', (event, url) => {
    const decision = classifyNavigation({ currentUrl: wc.getURL(), targetUrl: url, serverOrigin });
    if (decision === 'allow') return;
    event.preventDefault();
    if (decision === 'external' && isSafeExternalUrl(url)) void shell.openExternal(url);
  });
  wc.on('did-navigate', (_event, url) => {
    const origin = originOf(url);
    serverOrigin = origin && origin.startsWith('https://') ? origin : null;
    if (serverOrigin) updater.setServerOrigin(serverOrigin);
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());

  // Closing the window hides it to the tray; "Salir" really quits. Without a tray (e.g. GNOME
  // without the AppIndicator extension) closing quits, so the window can never get lost.
  mainWindow.on('close', (event) => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadFile(SETUP_PAGE);
}

// --- Permissions ----------------------------------------------------------------------------

function topLevelUrlOf(webContents) {
  try {
    return webContents ? webContents.getURL() : '';
  } catch {
    return '';
  }
}

function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(isPermissionAllowed({ permission, topLevelUrl: topLevelUrlOf(webContents), serverOrigin }));
  });
  ses.setPermissionCheckHandler((webContents, permission) =>
    isPermissionAllowed({ permission, topLevelUrl: topLevelUrlOf(webContents), serverOrigin }),
  );
  // Browser-mode screen share fallback (used only if the native engine is unavailable).
  // On Wayland, desktopCapturer goes through the xdg-desktop-portal picker.
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      const topLevelUrl = request.frame ? request.frame.top?.url ?? request.frame.url : '';
      if (!isTrustedServerUrl(topLevelUrl, serverOrigin)) {
        callback({});
        return;
      }
      desktopCapturer
        .getSources({ types: ['screen', 'window'] })
        .then((sources) => callback(sources[0] ? { video: sources[0] } : {}))
        .catch(() => callback({}));
    },
    { useSystemPicker: true },
  );
}

// --- Tray -----------------------------------------------------------------------------------

function buildTray() {
  // tray.png (24 px) + tray@2x.png (48 px): Electron picks the @2x file on HiDPI.
  tray = new Tray(nativeImage.createFromPath(TRAY_ICON_PATH));
  tray.setToolTip(visibleName);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Mostrar', click: showMain },
      { label: 'Ocultar', click: () => mainWindow && mainWindow.hide() },
      { label: 'Recargar página', click: () => mainWindow && mainWindow.webContents.reload() },
      { label: 'Cambiar servidor…', click: openServerSetup },
      { label: 'Buscar actualizaciones…', click: () => void updater.checkNow({ interactive: true }) },
      { type: 'separator' },
      { label: 'Salir', click: () => app.quit() },
    ]),
  );
  tray.on('click', toggleMain);
}

// --- IPC ------------------------------------------------------------------------------------

function setupIpc() {
  ipcMain.handle(IPC.nativeRequest, async (event, request) => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para el cliente nativo');
    return forwarder.request(request);
  });
  ipcMain.on(IPC.openServerSetup, (event) => {
    if (isTrustedSender(event)) openServerSetup();
  });
  const isLocalRtcPort = createLocalRtcProber();
  ipcMain.handle(IPC.probeLocalRtc, async (event, port) => {
    if (!isTrustedSender(event)) return false;
    return isLocalRtcPort(port);
  });
}

// --- App lifecycle --------------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);

  app.whenReady().then(() => {
    app.setAppUserModelId('app.discord2.desktop');
    Menu.setApplicationMenu(null);
    setupPermissions();
    setupIpc();
    updater.init();
    createWindow();
    try {
      buildTray();
    } catch (err) {
      console.error(`[desktop] system tray unavailable: ${err && err.message ? err.message : err}`);
    }
    void sidecar.start();
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => app.quit());
  }
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', () => {
    forwarder.close();
    sidecar.stop();
  });
  app.on('window-all-closed', () => app.quit());
}
