'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { engineProof, shellProof, probeEngine, resolveSecret, SUBPROTOCOL } = require('../src/ipcAuth');

const SECRET = 'e'.repeat(64);

test('proofs match the Rust side (HMAC-SHA256 over "discord2-ipc-v1|role|a|b")', () => {
  const expected = crypto.createHmac('sha256', SECRET).update('discord2-ipc-v1|engine|aa|bb').digest('hex');
  assert.equal(engineProof(SECRET, 'aa', 'bb'), expected);
  assert.notEqual(shellProof(SECRET, 'bb', 'aa'), engineProof(SECRET, 'aa', 'bb'));
});

test('resolveSecret: random per launch; DISCORD2_IPC_SECRET only for unpackaged dev runs', () => {
  const a = resolveSecret({ isPackaged: true, env: {} });
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, resolveSecret({ isPackaged: true, env: {} }));
  const dev = 'x'.repeat(40);
  assert.equal(resolveSecret({ isPackaged: false, env: { DISCORD2_IPC_SECRET: dev } }), dev);
  assert.notEqual(resolveSecret({ isPackaged: true, env: { DISCORD2_IPC_SECRET: dev } }), dev);
  assert.notEqual(resolveSecret({ isPackaged: false, env: { DISCORD2_IPC_SECRET: 'short' } }), 'short');
});

function fakeWs({ secret, refuse = false }) {
  return class {
    constructor(url, protocols) {
      this.protocols = protocols;
      queueMicrotask(() => (refuse ? this.onerror && this.onerror() : this.onopen && this.onopen()));
    }
    send(data) {
      const msg = JSON.parse(data);
      queueMicrotask(() => {
        if (msg.method === 'auth_hello') {
          this.cn = msg.params.client_nonce;
          const proof = secret ? engineProof(secret, this.cn, '1'.repeat(64)) : '0'.repeat(64);
          this.onmessage && this.onmessage({ data: JSON.stringify({ id: msg.id, result: { server_nonce: '1'.repeat(64), proof } }) });
        } else if (msg.method === 'auth_finish') {
          const ok = msg.params.proof === shellProof(secret, '1'.repeat(64), this.cn);
          this.onmessage && this.onmessage({ data: JSON.stringify({ id: msg.id, result: { ok } }) });
        }
      });
    }
    close() {}
  };
}

test('probeEngine tells our engine from an impostor', async () => {
  const url = 'ws://127.0.0.1:47821';
  assert.equal(await probeEngine({ url, secret: SECRET, WebSocketImpl: fakeWs({ secret: SECRET }) }), 'ours');
  assert.equal(await probeEngine({ url, secret: SECRET, WebSocketImpl: fakeWs({ secret: null }) }), 'foreign');
  assert.equal(await probeEngine({ url, secret: SECRET, WebSocketImpl: fakeWs({ secret: 'f'.repeat(64) }) }), 'foreign');
  // An old engine / any program that refuses the authenticated subprotocol.
  assert.equal(await probeEngine({ url, secret: SECRET, WebSocketImpl: fakeWs({ refuse: true }) }), 'foreign');
  assert.equal(SUBPROTOCOL, 'discord2-ipc.v1');
});
