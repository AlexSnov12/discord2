'use strict';

/** Address of the native engine's JSON-RPC WebSocket (`native-client/src/ipc.rs`). */
const NATIVE_IPC_HOST = '127.0.0.1';
const NATIVE_IPC_PORT = 47821;
const NATIVE_IPC_URL = `ws://${NATIVE_IPC_HOST}:${NATIVE_IPC_PORT}`;

const SIDECAR_NAME = 'discord2-native-client';

const CONNECT_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** `start_screen_share` waits for the user to pick a source in the OS portal dialog
 *  (the native client itself gives up after 60 s). */
const SCREEN_SHARE_REQUEST_TIMEOUT_MS = 65_000;

const MAX_SIDECAR_RESTARTS = 5;
const SIDECAR_STABLE_AFTER_MS = 30_000;

/** IPC channels shared by `main.js` and `preload.js`. */
const IPC = Object.freeze({
  nativeRequest: 'discord2:native-request',
  nativeEvent: 'discord2:native-event',
  captureThumbnails: 'discord2:capture-thumbnails',
  openServerSetup: 'discord2:open-server-setup',
  probeLocalRtc: 'discord2:probe-local-rtc',
  localRtcHosts: 'discord2:local-rtc-hosts',
  deviceInfo: 'discord2:device-info',
  // Main window shown and not minimized (`{ visible }`): with `backgroundThrottling: false`
  // the page's own visibility API never reports a minimized or tray-hidden window.
  windowVisibility: 'discord2:window-visibility',
  getWindowVisibility: 'discord2:get-window-visibility',
  // The machine goes to sleep or wakes up (`{ state: 'suspend' | 'resume' }`): the page leaves the
  // call cleanly before sleeping and rejoins at once on waking (powerMonitor).
  power: 'discord2:power',
  // Unread messages for the taskbar / dock badge (number ≥ 0).
  setBadge: 'discord2:set-badge',
  // Bring the main window to the front (click on a mention notice shown by the page).
  showWindow: 'discord2:show-window',
  // Keep the display on (true) while a stream or the cinema is on screen (voiceShell.js).
  setKeepAwake: 'discord2:set-keep-awake',
  // «Iniciar con el sistema» (`{ supported, enabled }`; desktopIntegration.js).
  getAutostart: 'discord2:get-autostart',
  setAutostart: 'discord2:set-autostart',
  // Global mute / deafen shortcuts while in a call: `{ mute, deafen }` accelerators or null to drop them.
  // The page sends it on joining (even with no shortcuts) and null on leaving, so main also knows a
  // call is live (the updater then waits instead of offering «Reiniciar ahora»).
  setVoiceHotkeys: 'discord2:set-voice-hotkeys',
  // A voice shortcut was pressed (`'mute' | 'deafen'`).
  voiceHotkey: 'discord2:voice-hotkey',
  // Diagnostic events of the shell for the server's logs (diagEvents.js): the waiting ones, then live.
  diagPending: 'discord2:diag-pending',
  diagEvent: 'discord2:diag-event',
  // Overlay (docs/overlay.md). Main window ⇄ shell:
  overlayGetState: 'discord2:overlay-get-state',
  overlaySetEnabled: 'discord2:overlay-set-enabled',
  overlaySetDisplay: 'discord2:overlay-set-display',
  overlaySetHotkeys: 'discord2:overlay-set-hotkeys',
  overlayRelaunch: 'discord2:overlay-relaunch',
  // Both windows:
  overlaySetVisible: 'discord2:overlay-set-visible',
  overlaySetInteractive: 'discord2:overlay-set-interactive',
  overlayPost: 'discord2:overlay-post',
  overlayMessage: 'discord2:overlay-message',
  overlayState: 'discord2:overlay-state',
  overlayHotkey: 'discord2:overlay-hotkey',
  // Overlay window only (API v2): whether any widget currently draws something.
  overlaySetContent: 'discord2:overlay-set-content',
});

module.exports = {
  NATIVE_IPC_HOST,
  NATIVE_IPC_PORT,
  NATIVE_IPC_URL,
  SIDECAR_NAME,
  CONNECT_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  SCREEN_SHARE_REQUEST_TIMEOUT_MS,
  MAX_SIDECAR_RESTARTS,
  SIDECAR_STABLE_AFTER_MS,
  IPC,
};
