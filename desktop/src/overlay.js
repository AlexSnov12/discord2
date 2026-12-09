'use strict';

/**
 * In-game overlay: an empty, transparent, always-on-top, click-through window that loads
 * `<server>/overlay`. The shell knows nothing about widgets: it shows/hides the window,
 * toggles click-through, registers two global shortcuts and relays opaque JSON messages
 * between the main window and the overlay page. Contract: `docs/overlay.md`.
 *
 * Electron modules are injected so the manager can be unit-tested with fakes.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  OVERLAY_API_VERSION,
  describeDisplay,
  detectLinuxSession,
  isOverlayUrl,
  normalizeAccelerator,
  overlayCapabilities,
  overlayUrlFor,
  parseOverlaySettings,
  sanitizeRelayMessage,
  x11OverlayProps,
  xidFromMediaSourceId,
} = require('./overlayPolicy');

const SETTINGS_FILE = 'overlay.json';

/** Reads `overlay.json` synchronously (needed before `app.ready` to pick the ozone platform). */
function loadOverlaySettings(userDataDir, readFile = fs.readFileSync) {
  try {
    return parseOverlaySettings(JSON.parse(readFile(path.join(userDataDir, SETTINGS_FILE), 'utf8')));
  } catch {
    return parseOverlaySettings(null);
  }
}

function saveOverlaySettings(userDataDir, settings, writeFile = fs.writeFileSync) {
  try {
    writeFile(path.join(userDataDir, SETTINGS_FILE), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`[overlay] could not save settings: ${err && err.message ? err.message : err}`);
  }
}

class OverlayManager {
  /**
   * @param {object} deps
   * @param {Function} deps.BrowserWindow
   * @param {object} deps.screen            Electron `screen`
   * @param {object} deps.globalShortcut    Electron `globalShortcut`
   * @param {string} deps.preloadPath       overlay preload script
   * @param {object} deps.settings          parsed settings (see `parseOverlaySettings`)
   * @param {(s: object) => void} deps.saveSettings
   * @param {() => string|null} deps.getServerOrigin
   * @param {(channel: string, payload: unknown) => void} deps.sendToMain
   * @param {(state: object) => void} [deps.onStateChange]
   * @param {string} deps.platform
   * @param {object} deps.env
   * @param {'x11'|'wayland'|null} deps.ozone   platform the app is actually running on (Linux)
   * @param {boolean} [deps.forcedX11]           the app was started with `--ozone-platform=x11`
   * @param {(file: string, args: string[]) => Promise<void>} [deps.execFile]
   * @param {boolean} [deps.xprop]               `xprop` is available
   * @param {() => void} [deps.relaunch]
   * @param {object} deps.channels              IPC channel names (`IPC.overlay*`)
   */
  constructor(deps) {
    this.deps = deps;
    this.settings = parseOverlaySettings(deps.settings);
    this.window = null;
    this.visible = true;
    this.interactive = false;
    /** API v2: does any widget draw something? `null` = the page never said (older web). */
    this.contentVisible = null;
    this.ready = false;
    this.hotkeyErrors = [];
    this.registered = [];
    this.relaunchNeeded = false;
  }

  // --- state ------------------------------------------------------------------------------

  capabilities() {
    const { platform, env, ozone, xprop } = this.deps;
    return overlayCapabilities({ platform, env, ozone, xprop: Boolean(xprop) });
  }

  displays() {
    const { screen } = this.deps;
    if (!screen) return [];
    const primaryId = screen.getPrimaryDisplay().id;
    return screen.getAllDisplays().map((d) => describeDisplay(d, primaryId));
  }

  getState() {
    const caps = this.capabilities();
    return {
      apiVersion: OVERLAY_API_VERSION,
      platform: this.deps.platform,
      enabled: this.settings.enabled,
      running: Boolean(this.window),
      visible: this.visible,
      interactive: this.interactive,
      displayId: this.settings.displayId,
      displays: this.displays(),
      hotkeys: { ...this.settings.hotkeys },
      hotkeyErrors: [...this.hotkeyErrors],
      capabilities: caps,
      needsRestart: this.relaunchNeeded || (this.settings.enabled && caps.needsRestart),
    };
  }

  emitState() {
    const state = this.getState();
    const { channels } = this.deps;
    this.deps.sendToMain(channels.overlayState, state);
    this.sendToOverlay(channels.overlayState, state);
    if (this.deps.onStateChange) this.deps.onStateChange(state);
    return state;
  }

  persist() {
    this.deps.saveSettings({ ...this.settings, hotkeys: { ...this.settings.hotkeys } });
  }

  // --- settings (from the main window) -----------------------------------------------------

  setEnabled(enabled) {
    const next = enabled === true;
    const changed = next !== this.settings.enabled;
    this.settings.enabled = next;
    if (changed) this.persist();
    // On Linux the X11 switch is only read at launch: enabling under native Wayland (or
    // disabling after it was forced) needs a restart to take effect.
    const { platform, forcedX11 } = this.deps;
    if (platform === 'linux') {
      const caps = this.capabilities();
      this.relaunchNeeded = next ? caps.needsRestart : Boolean(forcedX11);
    }
    this.sync();
    return this.emitState();
  }

  setDisplay(displayId) {
    this.settings.displayId = Number.isSafeInteger(displayId) ? displayId : null;
    this.persist();
    this.placeWindow();
    return this.emitState();
  }

  setHotkeys(hotkeys) {
    const src = hotkeys && typeof hotkeys === 'object' ? hotkeys : {};
    for (const name of ['toggle', 'interact']) {
      if (!(name in src)) continue;
      const v = normalizeAccelerator(src[name]);
      if (v !== null) this.settings.hotkeys[name] = v;
    }
    this.persist();
    if (this.window) this.registerHotkeys();
    return this.emitState();
  }

  relaunch() {
    if (this.deps.relaunch) this.deps.relaunch();
  }

  // --- runtime (from the overlay page or hotkeys) ------------------------------------------

  setVisible(visible) {
    this.visible = visible !== false;
    if (!this.visible) this.applyInteractive(false);
    this.applyVisibility();
    return this.emitState();
  }

  setInteractive(interactive) {
    this.applyInteractive(interactive === true);
    if (this.interactive && !this.visible) this.visible = true;
    // Edit mode always shows the window, even with no widget content.
    this.applyVisibility();
    return this.emitState();
  }

  /**
   * From the overlay page (API v2): whether any widget currently draws something. When none
   * does, the window is hidden (not just transparent): a visible full-screen layered window
   * keeps the compositor busy over the game and can stop it from using independent flip.
   */
  setContentVisible(hasContent) {
    const next = hasContent === true;
    if (next === this.contentVisible) return;
    this.contentVisible = next;
    this.applyVisibility();
  }

  /** Whether the window should be on screen right now. */
  shouldShow() {
    if (!this.visible) return false;
    if (this.interactive) return true;
    return this.contentVisible !== false;
  }

  toggleVisible() {
    return this.setVisible(!this.visible);
  }

  toggleInteractive() {
    return this.setInteractive(!this.interactive);
  }

  onHotkey(name) {
    if (name === 'toggle') this.toggleVisible();
    else if (name === 'interact') this.toggleInteractive();
    this.sendToOverlay(this.deps.channels.overlayHotkey, name);
  }

  // --- window lifecycle --------------------------------------------------------------------

  /** Creates or destroys the window so it matches the settings and the current server. */
  sync() {
    const url = overlayUrlFor(this.deps.getServerOrigin());
    const caps = this.capabilities();
    const shouldRun = this.settings.enabled && caps.supported && url !== null;
    if (!shouldRun) {
      this.destroyWindow();
      return;
    }
    if (!this.window) this.createWindow();
    else if (!isOverlayUrl(this.window.webContents.getURL(), this.deps.getServerOrigin())) {
      this.ready = false;
      void this.window.loadURL(url);
    }
  }

  createWindow() {
    const { BrowserWindow, preloadPath, platform } = this.deps;
    const url = overlayUrlFor(this.deps.getServerOrigin());
    const win = new BrowserWindow({
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: 'discord2-overlay',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        autoplayPolicy: 'document-user-activation-required',
        // Hidden while idle (setContentVisible): let Chromium throttle its timers then.
        backgroundThrottling: true,
      },
    });
    this.window = win;
    this.ready = false;
    win.on('page-title-updated', (event) => event.preventDefault());
    win.setAlwaysOnTop(true, 'screen-saver');
    if (typeof win.setVisibleOnAllWorkspaces === 'function') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    this.applyInteractive(false);
    this.placeWindow();

    const wc = win.webContents;
    const origin = () => this.deps.getServerOrigin();
    wc.on('will-navigate', (event, target) => {
      if (!isOverlayUrl(target, origin())) event.preventDefault();
    });
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('did-finish-load', () => {
      // A (re)loaded page reports its content again; until then behave like API v1.
      this.contentVisible = null;
      this.ready = isOverlayUrl(wc.getURL(), origin());
      if (this.ready) this.sendToOverlay(this.deps.channels.overlayState, this.getState());
    });
    win.on('closed', () => {
      if (this.window === win) {
        this.window = null;
        this.ready = false;
        this.unregisterHotkeys();
      }
    });

    this.registerHotkeys();
    void this.applyX11Props(win).finally(() => {
      if (this.window !== win) return;
      void win.loadURL(url);
      this.applyVisibility();
    });
  }

  async applyX11Props(win) {
    const { platform, env, ozone, xprop, execFile } = this.deps;
    if (platform !== 'linux' || ozone !== 'x11' || !xprop || !execFile) return;
    const props = x11OverlayProps({ gamescope: detectLinuxSession(env, platform) === 'gamescope' });
    if (props.length === 0) return;
    const xid = xidFromMediaSourceId(win.getMediaSourceId());
    if (xid === null) return;
    for (const args of props) {
      try {
        await execFile('xprop', ['-id', String(xid), ...args]);
      } catch (err) {
        console.error(`[overlay] xprop failed: ${err && err.message ? err.message : err}`);
      }
    }
  }

  destroyWindow() {
    this.unregisterHotkeys();
    const win = this.window;
    this.window = null;
    this.ready = false;
    this.interactive = false;
    this.contentVisible = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  targetDisplay() {
    const { screen } = this.deps;
    const all = screen.getAllDisplays();
    return all.find((d) => d.id === this.settings.displayId) || screen.getPrimaryDisplay();
  }

  placeWindow() {
    if (!this.window || !this.deps.screen) return;
    const { x, y, width, height } = this.targetDisplay().bounds;
    this.window.setBounds({ x, y, width, height });
  }

  applyVisibility() {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (this.shouldShow()) {
      if (typeof win.isVisible === 'function' && win.isVisible()) return;
      win.showInactive();
      win.setAlwaysOnTop(true, 'screen-saver');
    } else {
      win.hide();
    }
  }

  applyInteractive(interactive) {
    this.interactive = interactive;
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    // Only edit mode may take the keyboard focus (Esc); otherwise the game keeps it. On X11 the
    // window is override-redirect and never gets the keyboard: the mouse and hotkey still work.
    if (interactive) {
      win.setIgnoreMouseEvents(false);
      if (typeof win.setFocusable === 'function') win.setFocusable(true);
      if (this.visible && typeof win.focus === 'function') win.focus();
    } else {
      win.setIgnoreMouseEvents(true, { forward: true });
      if (typeof win.setFocusable === 'function') win.setFocusable(false);
    }
  }

  registerHotkeys() {
    const { globalShortcut } = this.deps;
    this.unregisterHotkeys();
    this.hotkeyErrors = [];
    if (!globalShortcut) return;
    for (const name of ['toggle', 'interact']) {
      const accel = this.settings.hotkeys[name];
      if (!accel) continue;
      let ok = false;
      try {
        ok = globalShortcut.register(accel, () => this.onHotkey(name));
      } catch {
        ok = false;
      }
      if (ok) this.registered.push(accel);
      else this.hotkeyErrors.push(name);
    }
  }

  unregisterHotkeys() {
    const { globalShortcut } = this.deps;
    if (globalShortcut) {
      for (const accel of this.registered) {
        try {
          globalShortcut.unregister(accel);
        } catch {
          // already gone
        }
      }
    }
    this.registered = [];
  }

  // --- relay & IPC trust -------------------------------------------------------------------

  /** True when `event` comes from the overlay page's top frame on the trusted server. */
  isOverlaySender(event) {
    const win = this.window;
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== win.webContents.mainFrame) return false;
    return isOverlayUrl(frame.url, this.deps.getServerOrigin());
  }

  isOverlayWebContents(webContents) {
    return Boolean(this.window && !this.window.isDestroyed() && webContents === this.window.webContents);
  }

  sendToOverlay(channel, payload) {
    const win = this.window;
    if (!win || win.isDestroyed() || !this.ready) return false;
    if (!isOverlayUrl(win.webContents.getURL(), this.deps.getServerOrigin())) return false;
    win.webContents.send(channel, payload);
    return true;
  }

  /** Main window → overlay page. */
  relayToOverlay(msg) {
    const clean = sanitizeRelayMessage(msg);
    if (!clean) return false;
    return this.sendToOverlay(this.deps.channels.overlayMessage, clean);
  }

  /** Overlay page → main window. */
  relayToMain(msg) {
    const clean = sanitizeRelayMessage(msg);
    if (!clean) return false;
    this.deps.sendToMain(this.deps.channels.overlayMessage, clean);
    return true;
  }

  dispose() {
    this.destroyWindow();
  }
}

module.exports = { OverlayManager, loadOverlaySettings, saveOverlaySettings, SETTINGS_FILE };
