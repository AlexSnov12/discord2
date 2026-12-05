'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NativeForwarder, isValidRequest, requestTimeoutFor } = require('../src/nativeForwarder');

function mockWebSocket({ open = true } = {}) {
  const sockets = [];
  class MockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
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
      this.sent.push(JSON.parse(data));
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
  assert.equal(requestTimeoutFor('start_screen_share'), 65_000);
  assert.equal(requestTimeoutFor('get_status'), 15_000);
});

test('forwards requests with rewritten ids and restores the caller id', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const fw = new NativeForwarder({ url: 'ws://127.0.0.1:47821', WebSocketImpl: MockWS });

  const a = fw.request({ jsonrpc: '2.0', id: 7, method: 'get_status', params: {} });
  const b = fw.request({ jsonrpc: '2.0', id: 7, method: 'set_mic_muted', params: { muted: true } });
  await new Promise((r) => setTimeout(r, 0));
  const ws = sockets[0];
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
  const fw = new NativeForwarder({ WebSocketImpl: MockWS, onEvent: (e) => events.push(e) });

  const pending = fw.request({ id: 1, method: 'get_status' });
  await new Promise((r) => setTimeout(r, 0));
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
  const fw = new NativeForwarder({ WebSocketImpl: MockWS });
  await assert.rejects(fw.request({ id: 1, method: 'get_status' }), /No se pudo conectar/);
});

test('rejects malformed requests without connecting', async () => {
  const { MockWS, sockets } = mockWebSocket();
  const fw = new NativeForwarder({ WebSocketImpl: MockWS });
  await assert.rejects(fw.request({ id: 1 }), /inválida/);
  assert.equal(sockets.length, 0);
});
