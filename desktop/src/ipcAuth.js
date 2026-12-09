'use strict';

/**
 * Launch-time authentication with the native engine, both ways (mirror of
 * `native-client/src/ipc_auth.rs`).
 *
 * The shell generates a random secret per launch and writes it to the engine's stdin. Every
 * connection then runs a challenge/response over the JSON-RPC WebSocket:
 *   1. handshake with the `discord2-ipc.v1` subprotocol (without it the engine refuses);
 *   2. → `auth_hello { client_nonce }`, ← `{ server_nonce, proof }`: we check the engine's proof
 *      before sending anything else, so a foreign process on the port never sees room tokens or
 *      commands (and never learns the secret, which never goes over the socket);
 *   3. → `auth_finish { proof }`: the engine then starts delivering events and running commands.
 *
 * Development with an engine started by hand: run both with the same `DISCORD2_IPC_SECRET`
 * (see `resolveSecret`).
 */

const crypto = require('node:crypto');

const SUBPROTOCOL = 'discord2-ipc.v1';
const DOMAIN = 'discord2-ipc-v1';
const AUTH_TIMEOUT_MS = 3000;
const MIN_SECRET_LEN = 32;

class EngineAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EngineAuthError';
  }
}

function generateSecret() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Secret for this launch: a fresh random one, or — only in an unpackaged dev run — the value of
 * `DISCORD2_IPC_SECRET`, so `npm start` can talk to an engine started by hand with the same var.
 */
function resolveSecret({ isPackaged, env = process.env } = {}) {
  const fromEnv = String(env.DISCORD2_IPC_SECRET || '').trim();
  if (!isPackaged && fromEnv.length >= MIN_SECRET_LEN) return fromEnv;
  return generateSecret();
}

function hmac(secret, role, a, b) {
  return crypto.createHmac('sha256', Buffer.from(String(secret).trim(), 'utf8')).update(`${DOMAIN}|${role}|${a}|${b}`).digest('hex');
}

function engineProof(secret, clientNonce, serverNonce) {
  return hmac(secret, 'engine', clientNonce, serverNonce);
}

function shellProof(secret, serverNonce, clientNonce) {
  return hmac(secret, 'shell', serverNonce, clientNonce);
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/i.test(a)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * Runs steps 2–3 on an open WebSocket-like object (`send`, `onmessage`). Resolves when the
 * engine accepted us; rejects with `EngineAuthError` when the other end is not our engine.
 * Restores nothing: the caller installs its own `onmessage` afterwards.
 */
function authenticateSocket(sock, secret, { timeoutMs = AUTH_TIMEOUT_MS, randomBytes = crypto.randomBytes } = {}) {
  return new Promise((resolve, reject) => {
    if (!secret) {
      reject(new EngineAuthError('Falta el secreto del motor nativo'));
      return;
    }
    const clientNonce = randomBytes(32).toString('hex');
    let serverNonce = null;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.onmessage = null;
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(
      () => finish(new EngineAuthError('El servicio del puerto nativo no respondió a la autenticación')),
      timeoutMs,
    );
    sock.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        finish(new EngineAuthError('Respuesta no válida del servicio del puerto nativo'));
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id === 'auth-1') {
        const r = msg.result || {};
        if (typeof r.server_nonce !== 'string' || !safeEqualHex(r.proof, engineProof(secret, clientNonce, r.server_nonce))) {
          finish(new EngineAuthError('El servicio del puerto nativo no es el motor de esta app'));
          return;
        }
        serverNonce = r.server_nonce;
        try {
          sock.send(JSON.stringify({
            jsonrpc: '2.0',
            id: 'auth-2',
            method: 'auth_finish',
            params: { proof: shellProof(secret, serverNonce, clientNonce) },
          }));
        } catch (err) {
          finish(new EngineAuthError(`Error enviando al motor nativo: ${err && err.message ? err.message : err}`));
        }
      } else if (msg.id === 'auth-2') {
        if (serverNonce && msg.result && msg.result.ok === true) finish(null);
        else finish(new EngineAuthError('El motor nativo rechazó la autenticación'));
      }
      // Anything else (an impostor's chatter) is ignored until the timeout.
    };
    try {
      sock.send(JSON.stringify({ jsonrpc: '2.0', id: 'auth-1', method: 'auth_hello', params: { client_nonce: clientNonce } }));
    } catch (err) {
      finish(new EngineAuthError(`Error enviando al motor nativo: ${err && err.message ? err.message : err}`));
    }
  });
}

/**
 * Checks who owns the native port. Resolves `'ours'` (it proved it knows `secret`),
 * `'foreign'` (something answers but cannot prove it) or `'unreachable'`.
 */
function probeEngine({ url, secret, WebSocketImpl = globalThis.WebSocket, timeoutMs = AUTH_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let sock;
    let opened = false;
    let settled = false;
    const done = (verdict) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (sock) {
          sock.onclose = null;
          sock.onerror = null;
          sock.close();
        }
      } catch {
        // ignore
      }
      resolve(verdict);
    };
    const timer = setTimeout(() => done(opened ? 'foreign' : 'unreachable'), timeoutMs + 500);
    try {
      sock = new WebSocketImpl(url, SUBPROTOCOL);
    } catch {
      done('unreachable');
      return;
    }
    sock.onopen = () => {
      opened = true;
      authenticateSocket(sock, secret, { timeoutMs }).then(
        () => done('ours'),
        () => done('foreign'),
      );
    };
    // The port is taken (we only probe after a TCP connect succeeded) but the WebSocket failed:
    // not our engine either way.
    sock.onerror = () => done('foreign');
    sock.onclose = () => done('foreign');
  });
}

module.exports = {
  SUBPROTOCOL,
  EngineAuthError,
  generateSecret,
  resolveSecret,
  engineProof,
  shellProof,
  authenticateSocket,
  probeEngine,
};
