'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NativeForwarder, isValidRequest, requestTimeoutFor } = require('../src/nativeForwarder');
const { engineProof, shellProof, SUBPROTOCOL } = require('../src/ipcAuth');

const SECRET = 'a'.repeat(64);

/**
 * Fake engine socket. `engineSecret` is what the fake engine knows: the app's secret (our
 * engine), another one or `null` (an impostor that answers garbage / nothing).
 */
function mockWebSocket({ open = true, engineSecret = SECRET, impostor = null } = {}) {
  const sockets = [];
  class MockWS {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      this.authSent = [];
      this.serverNonce = 'b'.repeat(64);
      sockets.push(this);
      queueMicrotask(() => {
        if (open) {
          this.readyState = 1;
          this.onopen && this.onopen();
        } else {
          this.onerror && this.onerror();
        }
      });
    }
    send(data) {
      const msg = JSON.parse(data);
      if (msg.method === 'auth_hello' || msg.method === 'auth_finish') {
        this.authSent.push(msg);
        queueMicrotask(() => this.answerAuth(msg));
        return;
      }
      this.sent.push(msg);
    }
    answerAuth(msg) {
      if (impostor === 'silent') return;
      if (msg.method === 'auth_hello') {
        this.clientNonce = msg.params.client_nonce;
        const proof = engineSecret ? engineProof(engineSecret, this.clientNonce, this.serverNonce) : 'c'.repeat(64);
        this.reply({ jsonrpc: '2.0', id: msg.id, result: { server_nonce: this.serverNonce, proof } });
      } else {
        const ok = msg.params.proof === shellProof(engineSecret, this.serverNonce, this.clientNonce);
        this.reply(ok
          ? { jsonrpc: '2.0', id: msg.id, result: { ok: true } }
          : { jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Authentication failed' } });
      }
    }
    close() {
      this.readyState = 3;
    }
    reply(obj) {
      this.onmessage && this.onmessage({ data: JSON.stringify(obj) });
    }
    drop() {
      this.readyState = 3;
      this.onclose && this.onclose();
    }
  }
  return { MockWS, sockets };
}

test('validates JSON-RPC requests and picks per-method timeouts', () => {
  assert.equal(isValidRequest({ jsonrpc: '2.0', id: 1, method: 'get_status' }), true);
  assert.equal(isValidRequest({ id: 1 }), false);
  assert.equal(isValidRequest(null), false);
  assert.equal(isValidRequest([{ method: 'x' }]), false);
  assert.equal(isValidRequest({ id: 1, method: 'x' }), false, 'unknown engine methods are refused');
  assert.equal(isValidRequest({ id: 1, method: '__proto__' }), false);
  assert.equal(isValidRequest({ id: 1, method: 'start_screen_share' }), true);
  assert.equal(requestTimeoutFor('start_screen_share'), 65_000);
  assert.equal(requestTimeoutFor('get_status'), 15_000);
});

test('forwards requests with rewritten ids and restores the caller id', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const fw = new NativeForwarder({ url: 'ws://127.0.0.1:47821', WebSocketImpl: MockWS, secret: SECRET });

  const a = fw.request({ jsonrpc: '2.0', id: 7, method: 'get_status', params: {} });
  const b = fw.request({ jsonrpc: '2.0', id: 7, method: 'set_mic_muted', params: { muted: true } });
  await new Promise((r) => setTimeout(r, 5));
  const ws = sockets[0];
  assert.equal(ws.protocols, SUBPROTOCOL);
  assert.equal(sockets.length, 1, 'concurrent requests share one connection');
  assert.equal(ws.sent.length, 2);
  assert.notEqual(ws.sent[0].id, ws.sent[1].id);

  ws.reply({ jsonrpc: '2.0', id: ws.sent[1].id, result: { ok: true } });
  ws.reply({ jsonrpc: '2.0', id: ws.sent[0].id, error: { code: -1, message: 'boom' } });
  assert.deepEqual(await b, { jsonrpc: '2.0', id: 7, result: { ok: true } });
  assert.deepEqual(await a, { jsonrpc: '2.0', id: 7, error: { code: -1, message: 'boom' } });
  fw.close();
});

test('emits media events and bridge_disconnected, rejecting pending calls', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const events = [];
  const fw = new NativeForwarder({ WebSocketImpl: MockWS, onEvent: (e) => events.push(e), secret: SECRET });

  const pending = fw.request({ id: 1, method: 'get_status' });
  await new Promise((r) => setTimeout(r, 5));
  sockets[0].reply({ jsonrpc: '2.0', method: 'media_event', params: { event: 'mic_muted_changed', data: { muted: true } } });
  sockets[0].drop();

  await assert.rejects(pending, /Se perdió la conexión/);
  assert.deepEqual(events, [
    { event: 'mic_muted_changed', data: { muted: true } },
    { event: 'bridge_disconnected' },
  ]);
});

test('fails fast when the engine is not listening', async () => {
  const { MockWS } = mockWebSocket({ open: false });
  const fw = new NativeForwarder({ WebSocketImpl: MockWS, secret: SECRET });
  await assert.rejects(fw.request({ id: 1, method: 'get_status' }), /No se pudo conectar/);
});

test('rejects malformed requests without connecting', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const fw = new NativeForwarder({ WebSocketImpl: MockWS });
  await assert.rejects(fw.request({ id: 1 }), /inválida/);
  assert.equal(sockets.length, 0);
});

for (const [name, opts] of [
  ['does not know the secret', { engineSecret: null }],
  ['knows another secret', { engineSecret: 'd'.repeat(64) }],
  ['never answers the challenge', { impostor: 'silent' }],
]) {
  test(`an impostor on the port that ${name} never receives a command`, async () => {
    const { MockWS, sockets } = mockWebSocket(opts);
    const fw = new NativeForwarder({ WebSocketImpl: MockWS, secret: SECRET, authTimeoutMs: 50 });
    await assert.rejects(
      fw.request({ id: 1, method: 'join_room', params: { url: 'wss://x', token: 'livekit-token' } }),
      /no es el motor|no respondió|rechazó/,
    );
    assert.deepEqual(sockets[0].sent, [], 'no JSON-RPC command (or room token) was sent');
    assert.ok(sockets[0].authSent.every((m) => !JSON.stringify(m).includes(SECRET)), 'the secret never travels');
  });
}

test('without a secret the forwarder refuses to talk to the port', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const fw = new NativeForwarder({ WebSocketImpl: MockWS });
  await assert.rejects(fw.request({ id: 1, method: 'get_status' }), /Falta el secreto/);
  assert.deepEqual(sockets[0].sent, []);
});

test('the allowed methods are exactly the engine methods of native-client/src/ipc.rs', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'native-client', 'src', 'ipc.rs'), 'utf8');
  // A method may appear in more than one match arm (e.g. the slow ones dispatched as tasks).
  const engine = [...new Set([...src.matchAll(/^\s*"([a-z_]+)"\s*=>/gm)].map((m) => m[1]))].sort();
  const { ALLOWED_METHODS } = require('../src/nativeForwarder');
  assert.deepEqual([...ALLOWED_METHODS].sort(), engine);
});
