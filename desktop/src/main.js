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
  Notification,
  Tray,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  globalShortcut,
  nativeImage,
  powerMonitor,
  powerSaveBlocker,
  net,
  screen,
  session,
  shell,
} = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const { autoUpdater } = require('electron-updater');

const { IPC, NATIVE_IPC_PORT, NATIVE_IPC_URL, SIDECAR_NAME } = require('./config');
const { SidecarManager } = require('./sidecar');
const { probeEngine, resolveSecret } = require('./ipcAuth');
const { createRotatingLog } = require('./logFile');
const { startupLine, teeConsole } = require('./desktopLog');
const { RELOAD_DELAY_MS, decideRendererRecovery } = require('./crashRecovery');
const { NativeForwarder } = require('./nativeForwarder');
const { createLocalRtcProber, createLocalRtcHostsResolver } = require('./localRtc');
const {
  cachedLocalServer,
  hostResolverRule,
  loadLocalServerCache,
  mappableServer,
  probeLocalServer,
  saveLocalServerCache,
} = require('./localServer');
const { collectCaptureThumbnails } = require('./captureThumbnails');
const { CONSENT_TIMEOUT_MS, createScreenShareConsent } = require('./screenShareConsent');
const { createLivekitHosts } = require('./livekitHosts');
const { createUpdater } = require('./updater');
const { createDiagEvents, nativeExitFields } = require('./diagEvents');
const { relaunchAppImage } = require('./relaunch');
const { getDeviceInfo } = require('./deviceInfo');
const {
  LOAD_TIMEOUT_MS,
  describeLoadError,
  isConnectionFailure,
  isHttpsUrl,
  isServerDownStatus,
} = require('./connectionFailure');
const { chooseDisplaySource } = require('./displaySource');
const { contextMenuTemplate, pickSpellcheckLanguages } = require('./contextMenu');
const { mainWindowSize } = require('./windowSize');
const { nextZoom, restoreBounds } = require('./windowState');
const { shortcutFor } = require('./shortcuts');
const { HIDDEN_FLAG, createDesktopIntegration, startedHidden } = require('./desktopIntegration');
const { APP_NAME } = require('./brand');
const { isServerMoveUrl, movedServerOrigin, trustedLandingOrigin } = require('./serverMove');
const { OverlayManager, loadOverlaySettings, saveOverlaySettings } = require('./overlay');
const { X11_FLAG, argsWithOzone, runningOzoneFor, shouldForceX11 } = require('./overlayPolicy');
const { isOverlayUrl } = require('./overlayPolicy');
const { VoiceHotkeys, createKeepAwake, createMentionBadge, redDotBitmap } = require('./voiceShell');
const {
  createStorageFlusher,
  loadDesktopState,
  pinUserDataPath,
  saveDesktopState,
} = require('./persistence');
const {
  checkJoinRoomUrl,
  classifyNavigation,
  isPermissionAllowed,
  isSafeExternalUrl,
  isSetupPage,
  isTrustedServerUrl,
  originOf,
} = require('./policy');

const ROOT = path.join(__dirname, '..');
const SETUP_PAGE = path.join(ROOT, 'ui', 'index.html');
const ICON_PATH = path.join(ROOT, 'icons', 'icon.png');
/** Wait after the last move / resize before writing the window's bounds to disk. */
const WINDOW_STATE_SAVE_DELAY_MS = 800;
const TRAY_ICON_PATH = path.join(ROOT, 'icons', 'tray.png');
/** Icon copied to ~/.local/share/icons for the Linux menu entry (desktopIntegration.js). */
const MENU_ICON_PATH = path.join(ROOT, 'icons', '256x256.png');
/** Updater status for the tray tooltip («Descargando la versión 2.5.1… 42 %»), or null. */
let updaterStatusText = null;

// userData holds the login (cookies) and the saved server: keep it at the same path across
// versions, renames and reinstalls (`src/persistence.js`). Must run before anything reads it.
const USER_DATA = pinUserDataPath(app);
const desktopState = loadDesktopState(USER_DATA);

// Everything the shell prints also goes to logs/desktop.log (Windows has no console for a GUI
// app). Lines printed before `ready` wait in memory: the logs path is only safe to ask then.
const desktopLogFile = createRotatingLog({ dir: () => app.getPath('logs'), name: 'desktop.log' });
const earlyDesktopLines = [];
const rawConsole = teeConsole(console, (line) => {
  if (app.isReady()) desktopLogFile(line);
  else if (earlyDesktopLines.length < 200) earlyDesktopLines.push(line);
});

// --- Chromium switches (must be set before `ready`) ----------------------------------------
// Native Wayland when available (falls back to X11), with client-side decorations.
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
// Chromium keeps only the LAST `enable-features` switch, so every feature goes in this one list.
// On Linux, hardware video decoding (VAAPI) is off by default: receiving 1080p60 (e.g. on the
// Steam Deck) would otherwise decode H.264/VP8 in software. DISCORD2_NO_VAAPI_DECODE=1 turns it off.
// GlobalShortcutsPortal: global shortcuts (overlay, mute / deafen) through xdg-desktop-portal on
// native Wayland, where X11 key grabs do not exist.
const enabledFeatures = ['WaylandWindowDecorations', 'GlobalShortcutsPortal'];
if (process.platform === 'linux' && !['1', 'true'].includes(String(process.env.DISCORD2_NO_VAAPI_DECODE || '').toLowerCase())) {
  enabledFeatures.push('AcceleratedVideoDecodeLinuxGL', 'AcceleratedVideoDecodeLinuxZeroCopyGL', 'VaapiVideoDecoder');
}
app.commandLine.appendSwitch('enable-features', enabledFeatures.join(','));
// The in-game overlay needs always-on-top + absolute positioning, which Wayland does not offer to
// Electron: while it is enabled the app runs through XWayland (docs/overlay.md). Chromium only
// honours `--ozone-platform` from the real command line, so relaunch once with the flag.
const overlaySettings = loadOverlaySettings(USER_DATA);
const runningOzone = runningOzoneFor({ platform: process.platform, env: process.env, argv: process.argv });
const forcedX11 = process.platform === 'linux' && process.argv.includes(X11_FLAG);

/**
 * Restarts the app; on Linux with or without the XWayland flag per the overlay setting.
 * `appImage`: the image file to start (after an update it may have a new name); defaults to the
 * running one.
 */
function relaunchApp(settings = overlay ? overlay.settings : overlaySettings, { appImage } = {}) {
  // A restart (update, overlay) always shows the window, even if this run started in the tray.
  const args = argsWithOzone(
    process.argv.slice(1).filter((a) => a !== HIDDEN_FLAG),
    shouldForceX11({ platform: process.platform, env: process.env, settings }),
  );
  if (process.env.APPIMAGE) {
    // app.relaunch() dies with the AppImage mount: hand off to a shell outside it (relaunch.js).
    relaunchAppImage({ spawn, appImage: appImage || process.env.APPIMAGE, args });
    return;
  }
  app.relaunch({ args });
}

if (
  runningOzone === 'wayland' &&
  shouldForceX11({ platform: process.platform, env: process.env, settings: overlaySettings }) &&
  process.env.DISCORD2_OVERLAY_RELAUNCHED !== '1'
) {
  process.env.DISCORD2_OVERLAY_RELAUNCHED = '1'; // inherited by the relaunch: never loop
  relaunchApp(overlaySettings);
  app.exit(0);
}

// Only one copy of the app: a second launch (impatient double click) hands over to the first and
// quits before doing anything else. Taken after the overlay relaunch above, which must exit
// without holding the lock.
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) app.quit();

// When the saved server runs on this PC, talk to it over loopback instead of through the VPN
// tunnel that hides it (`src/localServer.js`): its upload is what limits screen-share viewers.
// Must be decided before `ready`, so it comes from the cache the last probe left (no I/O beyond
// reading it). RTC media has its own shortcut (`src/localRtc.js`).
const localServerHost = isPrimaryInstance
  ? cachedLocalServer(desktopState.serverUrl, loadLocalServerCache(USER_DATA))
  : null;
if (localServerHost) {
  app.commandLine.appendSwitch('host-resolver-rules', hostResolverRule(localServerHost));
  console.log(`[desktop] ${localServerHost} is served on this PC: using 127.0.0.1 (no VPN round trip)`);
}

function hasExecutable(name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

let mainWindow = null;
/** System tray icon, or null when the desktop has no tray (closing the window then quits). */
let tray = null;
/** Origin of the server loaded in the main window: the configured one, or null (`https://host[:port]`). */
let quitting = false;
/** Origin of the Discord 2 server currently loaded in the main window (`https://host[:port]`). */
let serverOrigin = null;
/**
 * The server the user picked in the server picker (or saved from a previous run). Unlike
 * `serverOrigin` it never follows redirects: it is the only possible update feed (`updater.js`).
 */
let configuredServer = originOf(desktopState.serverUrl);
/** Configured origin when the page started a move to the public address (serverMove.js), else null. */
let pendingMoveFrom = null;
/** Aborts a main-frame load that hangs (server not answering) and shows the offline page. */
let loadWatchdog = null;
/** Flushes cookies + Local Storage to disk soon after they change (set up when ready). */
let storageFlusher = null;

/** Loads the server picker; it falls back to our copy of the last server (`desktop-state.json`). */
function loadSetupPage(query = {}) {
  const q = { ...query };
  if (desktopState.serverUrl) q.saved = desktopState.serverUrl;
  return mainWindow.loadFile(SETUP_PAGE, { query: q });
}

function clearLoadWatchdog() {
  if (loadWatchdog) clearTimeout(loadWatchdog);
  loadWatchdog = null;
}

/** Replaces a failed/hung server load with «No se puede conectar al servidor» (ui/index.html). */
function showConnectionError(url, reason) {
  clearLoadWatchdog();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  serverOrigin = null;
  forwarder.close();
  overlay.sync();
  console.warn(`[desktop] cannot reach ${originOf(url) || url}: ${reason}`);
  void loadSetupPage({ offline: originOf(url) || String(url), reason });
}

function rememberServer(origin) {
  if (!origin || desktopState.serverUrl === origin) return;
  desktopState.serverUrl = origin;
  saveDesktopState(USER_DATA, desktopState);
  void refreshLocalServerCache(origin);
}

/**
 * Probes (async, in this process) whether `serverUrl` is served on this PC and saves the answer
 * for the next launch. If the shortcut is active now but nothing listens on loopback any more
 * (the server moved to another machine), restart once without it.
 */
async function refreshLocalServerCache(serverUrl) {
  const verdict = await probeLocalServer(serverUrl);
  if (verdict === 'n/a') return;
  const host = verdict === 'local' ? mappableServer(serverUrl).host : null;
  saveLocalServerCache(USER_DATA, host);
  if (localServerHost && !host && verdict === 'refused' && serverUrl === desktopState.serverUrl) {
    console.warn(`[desktop] ${localServerHost} is no longer served on this PC: restarting without the loopback shortcut`);
    relaunchApp();
    app.quit();
  } else if (host && host !== localServerHost) {
    console.log(`[desktop] ${host} is served on this PC: the next launch will use 127.0.0.1`);
  }
}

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

// Windows has no console for a GUI app: keep the engine's output in
// %APPDATA%\discord2-desktop\logs\native-client.log (~/.config/discord2-desktop/logs on Linux).
const nativeLogFile = createRotatingLog({ dir: () => app.getPath('logs') });

// Launch secret shared with the engine (on its stdin) for the IPC challenge/response
// (`src/ipcAuth.js`). Lives only in this process's memory.
const nativeSecret = resolveSecret({ isPackaged: app.isPackaged });
let foreignEngineWarned = false;

function warnForeignEngine() {
  const message = `Otro programa está usando el puerto ${NATIVE_IPC_PORT}, que necesita el motor de audio y pantalla de la app.`;
  sendToRenderer(IPC.nativeEvent, { event: 'error', data: { message } });
  if (foreignEngineWarned || !app.isReady()) return;
  foreignEngineWarned = true;
  const opts = {
    type: 'warning',
    buttons: ['Aceptar'],
    title: 'Motor nativo no disponible',
    message,
    detail:
      'Por seguridad la app no se conecta a él. La voz y la pantalla compartida usarán el modo del navegador. ' +
      'Cierra ese programa (o reinicia el equipo) y vuelve a abrir la app para recuperar el motor nativo.',
  };
  void (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, opts) : dialog.showMessageBox(opts));
}

const sidecar = new SidecarManager({
  binaryPath: sidecarBinaryPath(),
  secret: nativeSecret,
  probeEngine: () => probeEngine({ url: NATIVE_IPC_URL, secret: nativeSecret }),
  onForeignEngine: warnForeignEngine,
  log: (msg) => {
    // The engine's output has its own file (native-client.log): keep it out of desktop.log.
    rawConsole.error(msg);
    nativeLogFile(msg);
  },
  onExit: (info) => diagEvents.report('voz', 'native_exit', nativeExitFields(info), 'error'),
  onGiveUp: () =>
    sendToRenderer(IPC.nativeEvent, {
      event: 'error',
      data: { message: 'El cliente nativo de medios se ha detenido' },
    }),
});

const forwarder = new NativeForwarder({
  secret: nativeSecret,
  onEvent: (payload) => sendToRenderer(IPC.nativeEvent, payload),
});

const overlay = new OverlayManager({
  BrowserWindow,
  get screen() {
    return app.isReady() ? screen : null;
  },
  globalShortcut,
  preloadPath: path.join(__dirname, 'overlayPreload.js'),
  settings: overlaySettings,
  saveSettings: (s) => saveOverlaySettings(USER_DATA, s),
  getServerOrigin: () => serverOrigin,
  sendToMain: (channel, payload) => sendToRenderer(channel, payload),
  onStateChange: () => refreshTrayMenu(),
  platform: process.platform,
  env: process.env,
  ozone: runningOzone,
  forcedX11,
  xprop: process.platform === 'linux' && hasExecutable('xprop'),
  execFile: (file, args) =>
    new Promise((resolve, reject) => {
      execFile(file, args, { timeout: 3000 }, (err) => (err ? reject(err) : resolve()));
    }),
  relaunch: () => {
    relaunchApp();
    app.quit();
  },
  channels: IPC,
});

// Linux menu entry / icon (AppImage) and «Iniciar con el sistema» (desktopIntegration.js).
const desktopIntegration = createDesktopIntegration({
  app,
  fs,
  home: require('node:os').homedir(),
  iconPath: MENU_ICON_PATH,
  log: (msg) => console.log(msg),
});

// Shell events for the server's diagnostic logs, sent by the page (diagEvents.js).
const diagEvents = createDiagEvents({ send: (event) => sendToRenderer(IPC.diagEvent, event) });

const updater = createUpdater({
  app,
  dialog,
  getMainWindow: () => mainWindow,
  autoUpdater,
  // Linux: after installing over the AppImage, start the (possibly renamed) new image once this
  // process is gone; `quitAndInstall` quits right after.
  relaunch: ({ appImage }) => relaunchApp(undefined, { appImage }),
  isInCall: () => voiceHotkeys.inCall,
  report: (ev, fields, level) => diagEvents.report('actualizacion', ev, fields, level),
  onStatus: (text) => {
    updaterStatusText = text;
    refreshTrayTooltip();
  },
  onProgress: (value) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (value === null) mainWindow.setProgressBar(-1);
    else if (value === 'indeterminate') mainWindow.setProgressBar(2, { mode: 'indeterminate' });
    else mainWindow.setProgressBar(value);
  },
  notify: (title, body) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, icon: ICON_PATH, silent: true });
    n.on('click', showMain);
    n.show();
  },
  log: (msg) => {
    console.warn(msg);
    nativeLogFile(msg);
  },
});

// Unread mentions on the taskbar / dock icon and global mute / deafen shortcuts (voiceShell.js).
const mentionBadge = createMentionBadge({
  app,
  platform: process.platform,
  getWindow: () => mainWindow,
  dotIcon: () => nativeImage.createFromBitmap(redDotBitmap(), { width: 16, height: 16 }),
});
const keepAwake = createKeepAwake({ powerSaveBlocker, log: (msg) => console.log(msg) });
const voiceHotkeys = new VoiceHotkeys({
  globalShortcut,
  onHotkey: (name) => sendToRenderer(IPC.voiceHotkey, name),
});

function refreshTrayTooltip() {
  if (!tray) return;
  tray.setToolTip(updaterStatusText ? `${APP_NAME} — ${updaterStatusText}` : APP_NAME);
}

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
  overlay.sync();
  void loadSetupPage({ setup: '1' });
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
  // Fits the work area of the main display (small laptops, high scaling: windowSize.js), or
  // where the user left it if that display is still there (windowState.js).
  const size = mainWindowSize(screen.getPrimaryDisplay().workAreaSize);
  const restored = restoreBounds(desktopState.window, screen.getAllDisplays(), {
    width: size.minWidth,
    height: size.minHeight,
  });
  mainWindow = new BrowserWindow({
    title: APP_NAME,
    ...size,
    ...(restored
      ? { x: restored.x, y: restored.y, width: restored.width, height: restored.height }
      : { center: true }),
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
  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    if (restored && restored.maximized) mainWindow.maximize();
    // Started with the system: straight to the tray (without a tray, show it or it would be lost).
    if (startedHidden(process.argv) && tray) {
      console.log('[desktop] started with --hidden: window kept in the tray');
      return;
    }
    mainWindow.show();
  });
  trackWindowState(mainWindow);
  setupZoomAndShortcuts(wc);
  // The page cannot see a minimized or tray-hidden window (`backgroundThrottling: false`
  // keeps it 'visible'): tell it, so it can drop video nobody can see (own share preview).
  const reportVisibility = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    sendToRenderer(IPC.windowVisibility, {
      visible: mainWindow.isVisible() && !mainWindow.isMinimized(),
    });
  };
  for (const evt of ['show', 'hide', 'minimize', 'restore']) mainWindow.on(evt, reportVisibility);
  // A new or reloaded page starts outside any call and with nothing unread: drop what the old one set.
  wc.on('did-navigate', () => {
    voiceHotkeys.clear();
    mentionBadge.set(0);
    keepAwake.set(false);
    // Its diagnostic events wait until the new page subscribes again.
    diagEvents.pageLoading();
  });
  mainWindow.on('focus', () => mainWindow && !mainWindow.isDestroyed() && mainWindow.flashFrame(false));

  wc.on('will-navigate', (event, url) => {
    const currentUrl = wc.getURL();
    const decision = classifyNavigation({ currentUrl, targetUrl: url, serverOrigin });
    if (decision === 'allow') {
      // Leaving the server picker: this is the server the user chose.
      if (isSetupPage(currentUrl) && isHttpsUrl(url)) {
        configuredServer = originOf(url);
        rememberServer(configuredServer);
      }
      // The page moves to the server's public address: adopt where it lands (did-navigate).
      pendingMoveFrom = isServerMoveUrl(url, configuredServer) ? configuredServer : null;
      return;
    }
    event.preventDefault();
    if (decision === 'external' && isSafeExternalUrl(url)) void shell.openExternal(url);
  });
  // Server down: never leave the window black (connectionFailure.js).
  wc.on('did-start-navigation', (details, legacyUrl, legacyInPlace, legacyMainFrame) => {
    const url = details && details.url !== undefined ? details.url : legacyUrl;
    const isMainFrame = details && details.isMainFrame !== undefined ? details.isMainFrame : legacyMainFrame;
    const sameDocument = details && details.isSameDocument !== undefined ? details.isSameDocument : legacyInPlace;
    if (!isMainFrame || sameDocument || !isHttpsUrl(url)) return;
    clearLoadWatchdog();
    loadWatchdog = setTimeout(() => {
      loadWatchdog = null;
      wc.stop();
      showConnectionError(url, 'El servidor tarda demasiado en responder.');
    }, LOAD_TIMEOUT_MS);
  });
  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isConnectionFailure({ errorCode, isMainFrame, url: validatedURL })) {
      if (isMainFrame) clearLoadWatchdog();
      return;
    }
    showConnectionError(validatedURL, describeLoadError(errorCode, errorDescription));
  });
  wc.on('did-navigate', (_event, url, httpResponseCode) => {
    clearLoadWatchdog();
    if (isHttpsUrl(url) && isServerDownStatus(httpResponseCode)) {
      showConnectionError(url, `El servidor respondió con un error ${httpResponseCode}: puede que esté reiniciándose.`);
      return;
    }
    const moved = movedServerOrigin({ moveFrom: pendingMoveFrom, configuredOrigin: configuredServer, landedUrl: url });
    pendingMoveFrom = null;
    if (moved) {
      console.warn(`[desktop] the server moved to ${moved}: saved as the server and update feed`);
      configuredServer = moved;
      rememberServer(moved);
    }
    // Only the configured server is trusted (native bridge, permissions): never an origin some other
    // redirect landed on. The deliberate move above is the one way to change it.
    serverOrigin = trustedLandingOrigin({ landedUrl: url, configuredOrigin: configuredServer });
    if (!serverOrigin && isHttpsUrl(url)) {
      console.warn(`[desktop] landed on ${originOf(url)}, not the configured server ${configuredServer}: no native features`);
    }
    if (serverOrigin) {
      // The feed is the configured server, never this (possibly redirected) origin.
      updater.setServer({ configuredOrigin: configuredServer, visitedOrigin: serverOrigin });
      if (storageFlusher) storageFlusher.schedule();
    }
    overlay.sync();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.on('context-menu', (_event, params) => showContextMenu(wc, params));
  // A dead renderer (out of memory, GPU driver crash) would leave the window blank: log it and
  // reload, a few times at most (crashRecovery.js).
  let rendererReloads = [];
  wc.on('render-process-gone', (_event, details) => {
    const reason = details && details.reason;
    keepAwake.set(false);
    console.error(`[desktop] renderer gone: ${reason} (exit code ${details && details.exitCode})`);
    if (quitting) return;
    const decision = decideRendererRecovery({ reason, history: rendererReloads, now: Date.now() });
    rendererReloads = decision.history;
    if (!decision.reload) {
      if (reason !== 'clean-exit') console.error('[desktop] renderer keeps crashing: not reloading again (tray › Recargar página)');
      return;
    }
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed() || quitting) return;
      // A blank page has no URL worth keeping: start from the server picker, which reconnects.
      if (serverOrigin) mainWindow.webContents.reload();
      else void loadSetupPage();
    }, RELOAD_DELAY_MS);
  });
  wc.on('unresponsive', () => console.warn('[desktop] main window unresponsive'));
  wc.on('responsive', () => console.warn('[desktop] main window responsive again'));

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
    // The overlay must never keep the app alive on its own.
    overlay.dispose();
  });

  void loadSetupPage();
}

/** Saves the window's bounds (the normal ones when maximized) a moment after it moves or resizes. */
function trackWindowState(win) {
  let timer = null;
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return;
    desktopState.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveDesktopState(USER_DATA, desktopState);
  };
  const later = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, WINDOW_STATE_SAVE_DELAY_MS);
  };
  for (const evt of ['resize', 'move', 'maximize', 'unmaximize']) win.on(evt, later);
  win.on('close', save);
}

/**
 * Remembered zoom (Ctrl + / − / 0 and Ctrl + wheel) and the usual window shortcuts, which the app
 * lost with its menu bar (shortcuts.js). Reloading in a call asks first: it would hang up.
 */
function setupZoomAndShortcuts(wc) {
  const applyZoom = () => wc.setZoomLevel(desktopState.zoom || 0);
  const zoom = (direction) => {
    desktopState.zoom = nextZoom(desktopState.zoom, direction);
    applyZoom();
    saveDesktopState(USER_DATA, desktopState);
  };
  wc.on('did-navigate', applyZoom);
  wc.on('zoom-changed', (_event, direction) => zoom(direction));
  wc.on('before-input-event', (event, input) => {
    const action = shortcutFor(input);
    if (!action) return;
    event.preventDefault();
    if (action === 'zoomIn') zoom('in');
    else if (action === 'zoomOut') zoom('out');
    else if (action === 'zoomReset') zoom('reset');
    else if (action === 'toggleFullscreen') mainWindow.setFullScreen(!mainWindow.isFullScreen());
    else void reloadPage({ ignoreCache: action === 'reloadIgnoringCache' });
  });
}

/** Reloads the page; in a call, only after confirming (the reload leaves the call). */
async function reloadPage({ ignoreCache = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (voiceHotkeys.inCall) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      title: 'Recargar',
      message: '¿Recargar la página?',
      detail: 'Estás en una llamada: al recargar saldrás de ella y volverás a entrar a mano.',
      buttons: ['Recargar', 'Cancelar'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0 || !mainWindow || mainWindow.isDestroyed()) return;
  }
  if (ignoreCache) mainWindow.webContents.reloadIgnoringCache();
  else mainWindow.webContents.reload();
}

/** Right-click menu: spellchecker, cut / copy / paste, links and images (contextMenu.js). */
function showContextMenu(wc, params) {
  const template = contextMenuTemplate(params, {
    isSafeExternalUrl,
    actions: {
      replaceMisspelling: (word) => wc.replaceMisspelling(word),
      addToDictionary: (word) => wc.session.addWordToSpellCheckerDictionary(word),
      openLink: (url) => void shell.openExternal(url),
      copyLink: (url) => clipboard.writeText(url),
      copyImage: (x, y) => wc.copyImageAt(x, y),
      // No savePath: Electron asks where to save it with the system dialog.
      saveImage: (url) => wc.downloadURL(url),
    },
  });
  if (template.length === 0 || !mainWindow || mainWindow.isDestroyed()) return;
  Menu.buildFromTemplate(template).popup({ window: mainWindow });
}

/**
 * Spellchecker in Spanish and English (Linux; Windows uses the system one). On Linux Chromium
 * downloads the hunspell dictionaries from Google's CDN the first time; DISCORD2_SPELLCHECK_DICT_URL
 * points it elsewhere (a folder with the `.bdic` files), DISCORD2_SPELLCHECK=0 turns it off.
 */
function setupSpellcheck(ses) {
  if (['0', 'false'].includes(String(process.env.DISCORD2_SPELLCHECK || '').toLowerCase())) {
    ses.setSpellCheckerEnabled(false);
    return;
  }
  if (process.platform === 'darwin') return;
  if (process.env.DISCORD2_SPELLCHECK_DICT_URL) ses.setSpellCheckerDictionaryDownloadURL(process.env.DISCORD2_SPELLCHECK_DICT_URL);
  const languages = pickSpellcheckLanguages(ses.availableSpellCheckerLanguages);
  if (languages.length) ses.setSpellCheckerLanguages(languages);
}

// --- Permissions ----------------------------------------------------------------------------

function topLevelUrlOf(webContents) {
  try {
    return webContents ? webContents.getURL() : '';
  } catch {
    return '';
  }
}

/** Resolves the index of the clicked source, or -1 (Cancelar / closed). */
async function askDisplaySource(labels) {
  const opts = {
    type: 'question',
    title: 'Compartir pantalla',
    message: '¿Qué quieres compartir?',
    detail: 'El motor nativo no está disponible: se compartirá con el modo del navegador.',
    buttons: [...labels, 'Cancelar'],
    cancelId: labels.length,
    defaultId: labels.length,
    noLink: true,
  };
  const { response } =
    mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, opts)
      : await dialog.showMessageBox(opts);
  return response < labels.length ? response : -1;
}

/** Native confirmation for a screen share ordered without a click (screenShareConsent.js). */
async function askScreenShareConsent(label) {
  showMain();
  const opts = {
    type: 'warning',
    title: 'Compartir pantalla',
    message: `¿Compartir ${label}?`,
    detail:
      'La página ha pedido empezar a compartir sin que hayas pulsado nada. Si no lo has pedido tú, cancela.',
    buttons: ['Compartir', 'Cancelar'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    signal: AbortSignal.timeout(CONSENT_TIMEOUT_MS),
  };
  const { response } =
    mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, opts)
      : await dialog.showMessageBox(opts);
  return response === 0;
}

/** LiveKit hosts the configured server announces (livekitHosts.js), asked from this process. */
const livekitHostsFor = createLivekitHosts({
  fetchJson: async (url, { signal }) => {
    const res = await net.fetch(url, { signal, cache: 'no-store', redirect: 'error' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  },
  log: (msg) => console.warn(msg),
});

const screenShareConsent = createScreenShareConsent({
  ask: askScreenShareConsent,
  listSources: async () => {
    const res = await forwarder.request({ id: 'consent', method: 'list_capture_sources' });
    return res && res.result && Array.isArray(res.result.sources) ? res.result.sources : [];
  },
  log: (msg) => console.warn(msg),
});

function setupPermissions() {
  const ses = session.defaultSession;
  try {
    setupSpellcheck(ses);
  } catch (err) {
    console.warn(`[desktop] spellchecker: ${err && err.message ? err.message : err}`);
  }
  // A login sets the session cookie: write it to disk soon, not «some time later», so an
  // installer that kills the app right after does not log the user out.
  storageFlusher = createStorageFlusher(ses);
  ses.cookies.on('changed', () => storageFlusher.schedule());
  // The overlay window shares the session (cookies) but never gets media/other permissions.
  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    if (overlay.isOverlayWebContents(webContents)) return callback(false);
    callback(isPermissionAllowed({ permission, topLevelUrl: topLevelUrlOf(webContents), serverOrigin }));
  });
  ses.setPermissionCheckHandler((webContents, permission) =>
    !overlay.isOverlayWebContents(webContents) &&
    isPermissionAllowed({ permission, topLevelUrl: topLevelUrlOf(webContents), serverOrigin }),
  );
  // Browser-mode screen share fallback (used only if the native engine is unavailable).
  // On Wayland, desktopCapturer goes through the xdg-desktop-portal picker.
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      const topLevelUrl = request.frame ? request.frame.top?.url ?? request.frame.url : '';
      if (!isTrustedServerUrl(topLevelUrl, serverOrigin) || isOverlayUrl(topLevelUrl, serverOrigin)) {
        callback({});
        return;
      }
      // Never share without an explicit choice (displaySource.js). On Wayland the portal dialog
      // already made the user pick; elsewhere we ask, and closing the dialog cancels.
      desktopCapturer
        .getSources({ types: ['screen', 'window'] })
        .then((sources) =>
          chooseDisplaySource({ sources, systemPicked: runningOzone === 'wayland', ask: askDisplaySource }),
        )
        .then((source) => callback(source ? { video: source } : {}))
        .catch(() => callback({}));
    },
    { useSystemPicker: true },
  );
}

// --- Tray -----------------------------------------------------------------------------------

function trayTemplate() {
  const items = [
    { label: 'Mostrar', click: showMain },
    { label: 'Ocultar', click: () => mainWindow && mainWindow.hide() },
    { label: 'Recargar página', click: () => void reloadPage() },
    { label: 'Cambiar servidor…', click: openServerSetup },
    { label: 'Buscar actualizaciones…', click: () => void updater.checkNow({ interactive: true }) },
  ];
  if (desktopIntegration.autostartSupported()) {
    items.push({
      label: 'Iniciar con el sistema',
      type: 'checkbox',
      checked: desktopIntegration.getAutostart(),
      click: (item) => setAutostart(item.checked),
    });
  }
  const state = overlay.getState();
  if (state.running) {
    items.push(
      { type: 'separator' },
      { label: 'Mostrar overlay', type: 'checkbox', checked: state.visible, click: () => overlay.toggleVisible() },
      { label: 'Editar overlay', type: 'checkbox', checked: state.interactive, click: () => overlay.toggleInteractive() },
    );
  }
  items.push({ type: 'separator' }, { label: 'Salir', click: () => app.quit() });
  return items;
}

/** «Iniciar con el sistema» from the tray or from Ajustes; returns the resulting state. */
function setAutostart(on) {
  let enabled = false;
  try {
    enabled = desktopIntegration.setAutostart(on === true);
  } catch (err) {
    console.warn(`[desktop] autostart: ${err && err.message ? err.message : err}`);
    enabled = desktopIntegration.getAutostart();
  }
  refreshTrayMenu();
  return { supported: desktopIntegration.autostartSupported(), enabled };
}

function refreshTrayMenu() {
  if (tray) tray.setContextMenu(Menu.buildFromTemplate(trayTemplate()));
}

function buildTray() {
  // tray.png (24 px) + tray@2x.png (48 px): Electron picks the @2x file on HiDPI.
  tray = new Tray(nativeImage.createFromPath(TRAY_ICON_PATH));
  refreshTrayTooltip();
  refreshTrayMenu();
  tray.on('click', toggleMain);
}

// --- IPC ------------------------------------------------------------------------------------

function setupIpc() {
  ipcMain.handle(IPC.nativeRequest, async (event, request, userGesture) => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para el cliente nativo');
    const verdict = await screenShareConsent(request, userGesture === true);
    if (verdict.denied) return verdict.denied;
    const order = verdict.request;
    if (order && order.method === 'join_room') {
      const url = order.params && order.params.url;
      const check = checkJoinRoomUrl(url, await livekitHostsFor(serverOrigin));
      if (!check.ok) {
        console.warn(`[desktop] join_room refused: LiveKit at ${check.host} is not this server's`);
        throw new Error('URL de LiveKit no válida para el motor nativo');
      }
    }
    return forwarder.request(order);
  });
  ipcMain.handle(IPC.captureThumbnails, async (event) => {
    if (!isTrustedSender(event)) return [];
    // On Linux desktopCapturer goes through the xdg-desktop-portal picker, and the native client
    // already opens that dialog to choose the source: thumbnails would show it twice.
    if (process.platform === 'linux') return [];
    return collectCaptureThumbnails({ desktopCapturer });
  });
  ipcMain.on(IPC.openServerSetup, (event) => {
    if (isTrustedSender(event)) openServerSetup();
  });
  ipcMain.handle(IPC.deviceInfo, (event) => (isTrustedSender(event) ? getDeviceInfo() : null));
  ipcMain.handle(IPC.diagPending, (event) => (isTrustedSender(event) ? diagEvents.drain() : []));
  ipcMain.handle(IPC.getWindowVisibility, (event) => {
    if (!isTrustedSender(event) || !mainWindow || mainWindow.isDestroyed()) return null;
    return { visible: mainWindow.isVisible() && !mainWindow.isMinimized() };
  });
  setupOverlayIpc();
  ipcMain.on(IPC.setBadge, (event, count) => {
    if (isTrustedSender(event)) mentionBadge.set(count);
  });
  ipcMain.on(IPC.setKeepAwake, (event, on) => {
    if (isTrustedSender(event)) keepAwake.set(on === true);
  });
  ipcMain.handle(IPC.getAutostart, (event) => {
    if (!isTrustedSender(event)) return null;
    return { supported: desktopIntegration.autostartSupported(), enabled: desktopIntegration.getAutostart() };
  });
  ipcMain.handle(IPC.setAutostart, (event, on) => (isTrustedSender(event) ? setAutostart(on === true) : null));
  ipcMain.on(IPC.showWindow, (event) => {
    if (isTrustedSender(event)) showMain();
  });
  ipcMain.handle(IPC.setVoiceHotkeys, (event, hotkeys) => {
    if (!isTrustedSender(event)) return { mute: false, deafen: false };
    return voiceHotkeys.set(hotkeys);
  });
  const isLocalRtcPort = createLocalRtcProber();
  ipcMain.handle(IPC.probeLocalRtc, async (event, port) => {
    if (!isTrustedSender(event)) return false;
    return isLocalRtcPort(port);
  });
  const localRtcHosts = createLocalRtcHostsResolver({ isLocalRtcPort });
  ipcMain.handle(IPC.localRtcHosts, async (event, port, serverIp) => {
    if (!isTrustedSender(event)) return null;
    return localRtcHosts(port, serverIp);
  });
}

function setupOverlayIpc() {
  const fromMain = (event) => isTrustedSender(event);
  const fromEither = (event) => isTrustedSender(event) || overlay.isOverlaySender(event);
  const denied = () => {
    throw new Error('Origen no autorizado para el overlay');
  };
  ipcMain.handle(IPC.overlayGetState, (event) => (fromEither(event) ? overlay.getState() : denied()));
  ipcMain.handle(IPC.overlaySetEnabled, (event, v) => (fromMain(event) ? overlay.setEnabled(v === true) : denied()));
  ipcMain.handle(IPC.overlaySetDisplay, (event, id) => (fromMain(event) ? overlay.setDisplay(id) : denied()));
  ipcMain.handle(IPC.overlaySetHotkeys, (event, hk) => (fromMain(event) ? overlay.setHotkeys(hk) : denied()));
  ipcMain.handle(IPC.overlaySetVisible, (event, v) => (fromEither(event) ? overlay.setVisible(v !== false) : denied()));
  ipcMain.handle(IPC.overlaySetInteractive, (event, v) =>
    fromEither(event) ? overlay.setInteractive(v === true) : denied(),
  );
  ipcMain.on(IPC.overlaySetContent, (event, hasContent) => {
    if (overlay.isOverlaySender(event)) overlay.setContentVisible(hasContent === true);
  });
  ipcMain.on(IPC.overlayRelaunch, (event) => {
    if (fromMain(event)) overlay.relaunch();
  });
  ipcMain.on(IPC.overlayPost, (event, msg) => {
    if (isTrustedSender(event)) overlay.relayToOverlay(msg);
    else if (overlay.isOverlaySender(event)) overlay.relayToMain(msg);
  });
}

function watchDisplays() {
  const replace = () => overlay.placeWindow();
  screen.on('display-added', () => overlay.emitState());
  screen.on('display-removed', () => {
    replace();
    overlay.emitState();
  });
  screen.on('display-metrics-changed', replace);
}

/**
 * GPU state for desktop.log. At `ready` the GPU process has not started yet and Chromium reports
 * everything as software (that misled the 2.11 logs); the real state comes with the first
 * `gpu-info-update`. To check by hand: `chrome://gpu` is not reachable in the app, but
 * `app.getGPUInfo('complete')` and this line say the same (docs/ARQUITECTURA.md).
 */
function logGpuStatus() {
  let logged = false;
  const log = (when) => {
    if (logged) return;
    logged = true;
    try {
      console.log(`[desktop] GPU (${when}): ${JSON.stringify(app.getGPUFeatureStatus())}`);
    } catch {
      // not available on this platform/version
    }
  };
  app.once('gpu-info-update', () => log('gpu-info-update'));
  setTimeout(() => log('sin gpu-info-update en 15 s'), 15_000).unref();
}

// --- App lifecycle --------------------------------------------------------------------------

if (isPrimaryInstance) {
  app.on('second-instance', showMain);
  // GPU / utility / zygote crashes: Chromium falls back on its own, but leave a trace.
  app.on('child-process-gone', (_event, details) => {
    if (details && details.reason !== 'clean-exit') {
      console.error(`[desktop] ${details.type} process gone: ${details.reason} (exit code ${details.exitCode})`);
    }
  });

  app.whenReady().then(() => {
    for (const line of earlyDesktopLines.splice(0)) desktopLogFile(line);
    console.log(
      `[desktop] ${startupLine({
        appVersion: app.getVersion(),
        versions: process.versions,
        platform: process.platform,
        osRelease: require('node:os').release(),
        arch: process.arch,
        ozone: runningOzone,
        argv: process.argv,
        packaged: app.isPackaged,
      })}`,
    );
    logGpuStatus();
    app.setAppUserModelId('app.discord2.desktop');
    try {
      desktopIntegration.syncLinux();
    } catch (err) {
      console.warn(`[desktop] desktop integration: ${err && err.message ? err.message : err}`);
    }
    Menu.setApplicationMenu(null);
    setupPermissions();
    setupIpc();
    updater.init();
    updater.startPeriodicChecks({ powerMonitor });
    // Sleep / wake: the page leaves the call cleanly before sleeping (no ghost for the others) and
    // rejoins at once on waking, with a fresh token.
    for (const state of ['suspend', 'resume']) {
      powerMonitor.on(state, () => sendToRenderer(IPC.power, { state }));
    }
    createWindow();
    watchDisplays();
    try {
      buildTray();
    } catch (err) {
      console.error(`[desktop] system tray unavailable: ${err && err.message ? err.message : err}`);
    }
    void sidecar.start();
    if (desktopState.serverUrl) void refreshLocalServerCache(desktopState.serverUrl);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => app.quit());
  }
  app.on('before-quit', () => {
    quitting = true;
    if (storageFlusher) storageFlusher.flushNow();
  });
  app.on('will-quit', () => {
    voiceHotkeys.clear();
    overlay.dispose();
    globalShortcut.unregisterAll();
    forwarder.close();
    sidecar.stop();
  });
  app.on('window-all-closed', () => app.quit());
}
