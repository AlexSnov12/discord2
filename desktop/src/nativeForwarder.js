'use strict';

const {
  NATIVE_IPC_URL,
  CONNECT_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  SCREEN_SHARE_REQUEST_TIMEOUT_MS,
} = require('./config');
const { SUBPROTOCOL, authenticateSocket } = require('./ipcAuth');

function requestTimeoutFor(method) {
  return method === 'start_screen_share' ? SCREEN_SHARE_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

/**
 * Engine methods the page may call (`native-client/src/ipc.rs`, `handle_request`). Anything else
 * is refused here, before it reaches the engine: a new engine method must be added on purpose.
 */
const ALLOWED_METHODS = new Set([
  'get_status',
  'join_room',
  'leave_room',
  'set_mic_muted',
  'set_deafened',
  'set_participant_volume',
  'set_stream_volume',
  'set_voice_volume',
  'set_input_gain',
  'get_input_level',
  'set_screen_preview_visible',
  'set_voice_leveling',
  'set_participant_muted',
  'set_hidden_screen_shares',
  'list_devices',
  'list_capture_sources',
  'set_audio_settings',
  'start_screen_share',
  'stop_screen_share',
]);

/** Validates a JSON-RPC 2.0 request coming from the renderer (shape + allowed method). */
function isValidRequest(request) {
  return (
    request !== null &&
    typeof request === 'object' &&
    !Array.isArray(request) &&
    typeof request.method === 'string' &&
    ALLOWED_METHODS.has(request.method)
  );
}

/**
 * JSON-RPC bridge for the page (renderer ⇄ main ⇄ ws://127.0.0.1:47821). Inside Electron the
 * page always goes through here: only this process knows the launch secret the engine requires.
 * Contract (mirrors the old Tauri `native_ipc_request` command):
 *  - `request(req)` resolves with the raw JSON-RPC response `{ jsonrpc, id, result | error }`
 *    using the caller's original id (ids are rewritten internally so callers never clash).
 *  - `onEvent(params)` receives the `params` of `media_event` notifications, and
 *    `{ event: 'bridge_disconnected' }` when an established link drops.
 *  - Every connection first runs the launch-time challenge/response (`ipcAuth.js`): nothing is
 *    sent to a process on the port that cannot prove it is the engine we started.
 */
class NativeForwarder {
  constructor({
    url = NATIVE_IPC_URL,
    WebSocketImpl = globalThis.WebSocket,
    onEvent = () => undefined,
    secret,
    authTimeoutMs,
  } = {}) {
    this.url = url;
    this.secret = secret;
    this.authTimeoutMs = authTimeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.onEvent = onEvent;
    this.socket = null;
    this.connecting = null;
    this.nextId = 1;
    /** @type {Map<number, { originalId: unknown, resolve: Function, reject: Function, timer: any }>} */
    this.pending = new Map();
  }

  connect() {
    if (this.socket && this.socket.readyState === 1) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      if (typeof this.WebSocketImpl !== 'function') {
        reject(new Error('WebSocket no disponible en el proceso principal'));
        return;
      }
      let sock;
      let settled = false;
      const timer = setTimeout(() => fail('Tiempo de espera agotado conectando con el cliente nativo'), CONNECT_TIMEOUT_MS);
      const fail = (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          sock && sock.close();
        } catch {
          // ignore
        }
        reject(new Error(message));
      };
      try {
        sock = new this.WebSocketImpl(this.url, SUBPROTOCOL);
      } catch (err) {
        fail(`No se pudo conectar con el cliente nativo: ${err && err.message ? err.message : err}`);
        return;
      }
      sock.onopen = () => {
        if (settled) return;
        authenticateSocket(sock, this.secret, this.authTimeoutMs ? { timeoutMs: this.authTimeoutMs } : undefined).then(
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.socket = sock;
            sock.onmessage = (ev) => this.handleMessage(ev.data);
            sock.onclose = () => this.handleClose(sock);
            sock.onerror = () => undefined;
            resolve(sock);
          },
          (err) => fail(err && err.message ? err.message : 'El servicio del puerto nativo no es el motor de esta app'),
        );
      };
      sock.onerror = () => fail('No se pudo conectar con el cliente nativo');
      sock.onclose = () => fail('No se pudo conectar con el cliente nativo');
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async request(request) {
    if (!isValidRequest(request)) throw new Error('Solicitud JSON-RPC inválida');
    const sock = await this.connect();
    const originalId = request.id === undefined ? null : request.id;

    if (originalId === null) {
      // Notification: fire and forget.
      sock.send(JSON.stringify({ ...request, jsonrpc: '2.0' }));
      return null;
    }

    const id = this.nextId++;
    const timeoutMs = requestTimeoutFor(request.method);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Tiempo de espera agotado en el cliente nativo'));
      }, timeoutMs);
      this.pending.set(id, { originalId, resolve, reject, timer });
      try {
        sock.send(JSON.stringify({ ...request, jsonrpc: '2.0', id }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Error enviando al cliente nativo: ${err && err.message ? err.message : err}`));
      }
    });
  }

  handleMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve({ ...msg, id: entry.originalId });
      return;
    }
    if (msg.method === 'media_event' && msg.params && typeof msg.params === 'object') {
      this.onEvent(msg.params);
    } else if (typeof msg.event === 'string') {
      this.onEvent(msg);
    }
  }

  handleClose(sock) {
    if (this.socket !== sock) return;
    this.socket = null;
    this.rejectAll('Se perdió la conexión con el cliente nativo');
    this.onEvent({ event: 'bridge_disconnected' });
  }

  rejectAll(message) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.pending.clear();
  }

  close() {
    const sock = this.socket;
    this.socket = null;
    this.rejectAll('Puente nativo cerrado');
    if (sock) {
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
  }
}

module.exports = { NativeForwarder, isValidRequest, requestTimeoutFor, ALLOWED_METHODS };
