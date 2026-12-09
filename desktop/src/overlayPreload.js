'use strict';

// Preload of the overlay window only (`<server>/overlay`). Sandboxed, context-isolated; the main
// process checks on every call that the sender is the overlay page of the trusted server.
// This API must stay generic: widgets are web code (docs/overlay.md).
const { contextBridge, ipcRenderer } = require('electron');

// Keep in sync with `src/config.js` (sandboxed preloads cannot `require` local files).
const IPC = Object.freeze({
  overlayGetState: 'discord2:overlay-get-state',
  overlaySetVisible: 'discord2:overlay-set-visible',
  overlaySetInteractive: 'discord2:overlay-set-interactive',
  overlayPost: 'discord2:overlay-post',
  overlayMessage: 'discord2:overlay-message',
  overlayState: 'discord2:overlay-state',
  overlayHotkey: 'discord2:overlay-hotkey',
  overlaySetContent: 'discord2:overlay-set-content',
});
// Keep in sync with OVERLAY_API_VERSION in `src/overlayPolicy.js`.
const OVERLAY_API_VERSION = 2;

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => undefined;
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld(
  'discord2Overlay',
  Object.freeze({
    apiVersion: OVERLAY_API_VERSION,
    platform: process.platform,
    /** `{ apiVersion, visible, interactive, displays, displayId, hotkeys, capabilities, … }` */
    getState: () => ipcRenderer.invoke(IPC.overlayGetState),
    /** false = click-through (default); true = the overlay takes the mouse (edit mode). */
    setInteractive: (interactive) => ipcRenderer.invoke(IPC.overlaySetInteractive, interactive === true),
    setVisible: (visible) => ipcRenderer.invoke(IPC.overlaySetVisible, visible !== false),
    /** Sends `{ type, ... }` to the main window. */
    post: (message) => ipcRenderer.send(IPC.overlayPost, message),
    /** Messages from the main window. */
    onMessage: (callback) => subscribe(IPC.overlayMessage, callback),
    onState: (callback) => subscribe(IPC.overlayState, callback),
    /**
     * API v2: tells the shell whether any widget draws something. With `false` (and outside
     * edit mode) the shell hides the window, so an idle overlay costs the game nothing.
     */
    setContentVisible: (hasContent) => ipcRenderer.send(IPC.overlaySetContent, hasContent === true),
    /** Global shortcut pressed: `'toggle' | 'interact'` (the shell already applied it). */
    onHotkey: (callback) => subscribe(IPC.overlayHotkey, callback),
  }),
);
