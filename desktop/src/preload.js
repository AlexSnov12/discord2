'use strict';

// Runs sandboxed in the main frame only (no Node APIs beyond `electron` IPC helpers).
// Exposes a minimal, frozen API; the main process re-checks the caller's origin on every call.
const { contextBridge, ipcRenderer } = require('electron');

// Keep in sync with `src/config.js` (sandboxed preloads cannot `require` local files).
const IPC = Object.freeze({
  nativeRequest: 'discord2:native-request',
  nativeEvent: 'discord2:native-event',
  captureThumbnails: 'discord2:capture-thumbnails',
  openServerSetup: 'discord2:open-server-setup',
  probeLocalRtc: 'discord2:probe-local-rtc',
  localRtcHosts: 'discord2:local-rtc-hosts',
  deviceInfo: 'discord2:device-info',
  windowVisibility: 'discord2:window-visibility',
  getWindowVisibility: 'discord2:get-window-visibility',
  power: 'discord2:power',
  setBadge: 'discord2:set-badge',
  showWindow: 'discord2:show-window',
  setKeepAwake: 'discord2:set-keep-awake',
  getAutostart: 'discord2:get-autostart',
  setAutostart: 'discord2:set-autostart',
  setVoiceHotkeys: 'discord2:set-voice-hotkeys',
  voiceHotkey: 'discord2:voice-hotkey',
  diagPending: 'discord2:diag-pending',
  diagEvent: 'discord2:diag-event',
  overlayGetState: 'discord2:overlay-get-state',
  overlaySetEnabled: 'discord2:overlay-set-enabled',
  overlaySetDisplay: 'discord2:overlay-set-display',
  overlaySetHotkeys: 'discord2:overlay-set-hotkeys',
  overlayRelaunch: 'discord2:overlay-relaunch',
  overlaySetVisible: 'discord2:overlay-set-visible',
  overlaySetInteractive: 'discord2:overlay-set-interactive',
  overlayPost: 'discord2:overlay-post',
  overlayMessage: 'discord2:overlay-message',
  overlayState: 'discord2:overlay-state',
});
// Keep in sync with OVERLAY_API_VERSION in `src/overlayPolicy.js`.
const OVERLAY_API_VERSION = 2;

/**
 * Transient user activation of this frame (a recent click or key press). Read here, in the
 * preload's isolated world, so page scripts cannot fake it; main asks before sharing the screen
 * on an order without it (`src/screenShareConsent.js`).
 */
function hasUserGesture() {
  try {
    return navigator.userActivation ? navigator.userActivation.isActive === true : false;
  } catch {
    return false;
  }
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => undefined;
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld(
  'discord2Desktop',
  Object.freeze({
    isDesktop: true,
    shell: 'electron',
    platform: process.platform,
    /** Forwards a JSON-RPC 2.0 request to the native engine; resolves with the raw response. */
    nativeRequest: (request) => ipcRenderer.invoke(IPC.nativeRequest, request, hasUserGesture()),
    /** Subscribes to native media events; returns an unsubscribe function. */
    onNativeEvent: (callback) => subscribe(IPC.nativeEvent, callback),
    /** Screen/window thumbnails from Electron's desktopCapturer (for the native source picker). */
    getCaptureThumbnails: () => ipcRenderer.invoke(IPC.captureThumbnails),
    /** Goes back to the bundled server picker. */
    openServerSetup: () => ipcRenderer.send(IPC.openServerSetup),
    /** True when the LiveKit RTC port is served on this machine's loopback (local RTC shortcut). */
    probeLocalRtcPort: (port) => ipcRenderer.invoke(IPC.probeLocalRtc, port),
    /**
     * Hosts for the local RTC candidates (`127.0.0.1` and this PC's address on the route to
     * `serverIp`) when the LiveKit RTC port is served on this machine, otherwise null.
     */
    localRtcHosts: (port, serverIp) => ipcRenderer.invoke(IPC.localRtcHosts, port, serverIp),
    /**
     * `{ platform, vendor, product, steamDeck }` of this machine (`src/deviceInfo.js`);
     * `steamDeck` is 'lcd', 'oled' or null. Used for hardware-specific screen-share defaults.
     */
    getDeviceInfo: () => ipcRenderer.invoke(IPC.deviceInfo),
    /**
     * `{ visible }` whenever the main window is hidden (tray), minimized or shown again.
     * Needed because `backgroundThrottling: false` keeps `document.visibilityState` at
     * 'visible'. Returns an unsubscribe function.
     */
    onWindowVisibility: (callback) => subscribe(IPC.windowVisibility, callback),
    getWindowVisibility: () => ipcRenderer.invoke(IPC.getWindowVisibility),
    /** `{ state: 'suspend' | 'resume' }` when the machine sleeps or wakes. Returns an unsubscribe function. */
    onPower: (callback) => subscribe(IPC.power, callback),
    /** Unread messages on the taskbar / dock icon (0 clears it). */
    setBadge: (count) => ipcRenderer.send(IPC.setBadge, count),
    /** Shows and focuses the main window (from the tray too), e.g. on a click on a notice. */
    showWindow: () => ipcRenderer.send(IPC.showWindow),
    /** Keeps the display on while true (a stream or the cinema on screen). */
    setKeepAwake: (on) => ipcRenderer.send(IPC.setKeepAwake, on === true),
    /**
     * «Iniciar con el sistema» (off by default): `get()` resolves `{ supported, enabled }`,
     * `set(on)` turns it on or off and resolves the same. Starts straight to the tray.
     */
    autostart: Object.freeze({
      get: () => ipcRenderer.invoke(IPC.getAutostart),
      set: (on) => ipcRenderer.invoke(IPC.setAutostart, on === true),
    }),
    /**
     * Global mute / deafen shortcuts (Electron accelerators) while in a call, or null to drop them.
     * Resolves `{ mute, deafen }` with whether each one could be registered.
     */
    setVoiceHotkeys: (hotkeys) => ipcRenderer.invoke(IPC.setVoiceHotkeys, hotkeys ?? null),
    /** `'mute'` or `'deafen'` when one of those shortcuts is pressed. Returns an unsubscribe function. */
    onVoiceHotkey: (callback) => subscribe(IPC.voiceHotkey, callback),
    /**
     * Diagnostic events of the shell (updater…) for the server's logs: `callback(event)` for each, first the ones
     * that were waiting. Returns an unsubscribe function.
     */
    onDiagEvent: (callback) => {
      const off = subscribe(IPC.diagEvent, callback);
      if (typeof callback === 'function') {
        void ipcRenderer
          .invoke(IPC.diagPending)
          .then((events) => (Array.isArray(events) ? events : []).forEach((e) => callback(e)))
          .catch(() => undefined);
      }
      return off;
    },
    /**
     * In-game overlay controls (docs/overlay.md). The shell only hosts an empty window that
     * loads `<server>/overlay`; widgets are web code, messages are opaque JSON objects.
     */
    overlay: Object.freeze({
      apiVersion: OVERLAY_API_VERSION,
      getState: () => ipcRenderer.invoke(IPC.overlayGetState),
      setEnabled: (enabled) => ipcRenderer.invoke(IPC.overlaySetEnabled, enabled === true),
      setDisplay: (displayId) => ipcRenderer.invoke(IPC.overlaySetDisplay, displayId ?? null),
      setHotkeys: (hotkeys) => ipcRenderer.invoke(IPC.overlaySetHotkeys, hotkeys),
      setVisible: (visible) => ipcRenderer.invoke(IPC.overlaySetVisible, visible !== false),
      setInteractive: (interactive) => ipcRenderer.invoke(IPC.overlaySetInteractive, interactive === true),
      relaunch: () => ipcRenderer.send(IPC.overlayRelaunch),
      /** Sends `{ type, ... }` to the overlay page (dropped if it is not open). */
      post: (message) => ipcRenderer.send(IPC.overlayPost, message),
      /** Messages from the overlay page. */
      onMessage: (callback) => subscribe(IPC.overlayMessage, callback),
      onState: (callback) => subscribe(IPC.overlayState, callback),
    }),
  }),
);
