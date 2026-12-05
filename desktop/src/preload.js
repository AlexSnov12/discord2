'use strict';

// Runs sandboxed in the main frame only (no Node APIs beyond `electron` IPC helpers).
// Exposes a minimal, frozen API; the main process re-checks the caller's origin on every call.
const { contextBridge, ipcRenderer } = require('electron');

// Keep in sync with `src/config.js` (sandboxed preloads cannot `require` local files).
const IPC = Object.freeze({
  nativeRequest: 'discord2:native-request',
  nativeEvent: 'discord2:native-event',
  openServerSetup: 'discord2:open-server-setup',
  probeLocalRtc: 'discord2:probe-local-rtc',
});

contextBridge.exposeInMainWorld(
  'discord2Desktop',
  Object.freeze({
    isDesktop: true,
    shell: 'electron',
    platform: process.platform,
    /** Forwards a JSON-RPC 2.0 request to the native engine; resolves with the raw response. */
    nativeRequest: (request) => ipcRenderer.invoke(IPC.nativeRequest, request),
    /** Subscribes to native media events; returns an unsubscribe function. */
    onNativeEvent: (callback) => {
      if (typeof callback !== 'function') return () => undefined;
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on(IPC.nativeEvent, listener);
      return () => ipcRenderer.removeListener(IPC.nativeEvent, listener);
    },
    /** Goes back to the bundled server picker. */
    openServerSetup: () => ipcRenderer.send(IPC.openServerSetup),
    /** True when the LiveKit RTC port is served on this machine's loopback (local RTC shortcut). */
    probeLocalRtcPort: (port) => ipcRenderer.invoke(IPC.probeLocalRtc, port),
  }),
);
