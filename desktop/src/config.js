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
  openServerSetup: 'discord2:open-server-setup',
  probeLocalRtc: 'discord2:probe-local-rtc',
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
