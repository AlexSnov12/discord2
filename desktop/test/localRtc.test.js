'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { isValidPort, isDisabled, probeLoopbackPort, createLocalRtcProber, CACHE_TTL_MS } = require('../src/localRtc');

test('only unprivileged integer ports are accepted', () => {
  assert.equal(isValidPort(20208), true);
  assert.equal(isValidPort(80), false);
  assert.equal(isValidPort(70000), false);
  assert.equal(isValidPort('20208'), false);
  assert.equal(isValidPort(20208.5), false);
});

test('DISCORD2_LOCAL_RTC=0 disables the shortcut', () => {
  assert.equal(isDisabled({}), false);
  assert.equal(isDisabled({ DISCORD2_LOCAL_RTC: '1' }), false);
  assert.equal(isDisabled({ DISCORD2_LOCAL_RTC: '0' }), true);
  assert.equal(isDisabled({ DISCORD2_LOCAL_RTC: 'off' }), true);
});

test('probe detects a listening loopback port and a closed one', async () => {
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  assert.equal(await probeLoopbackPort(port), true);
  await new Promise((r) => server.close(r));
  assert.equal(await probeLoopbackPort(port), false);
});

test('prober caches per port, honours the switch and rejects bad ports', async () => {
  let calls = 0;
  let t = 0;
  const prober = createLocalRtcProber({ env: {}, probe: async () => { calls += 1; return true; }, now: () => t });
  assert.equal(await prober(20208), true);
  assert.equal(await prober(20208), true);
  assert.equal(calls, 1);
  t += CACHE_TTL_MS + 1;
  assert.equal(await prober(20208), true);
  assert.equal(calls, 2);
  assert.equal(await prober(22), false);
  assert.equal(calls, 2);
  const off = createLocalRtcProber({ env: { DISCORD2_LOCAL_RTC: '0' }, probe: async () => true });
  assert.equal(await off(20208), false);
});
