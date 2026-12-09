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

const { isUsableIpv4, routeSourceIp, localHosts, createLocalRtcHostsResolver } = require('../src/localRtc');

test('only routable unicast IPv4 literals are usable local hosts', () => {
  assert.equal(isUsableIpv4('192.168.1.184'), true);
  assert.equal(isUsableIpv4('198.44.159.43'), true);
  assert.equal(isUsableIpv4('127.0.0.1'), false);
  assert.equal(isUsableIpv4('0.0.0.0'), false);
  assert.equal(isUsableIpv4('169.254.3.4'), false);
  assert.equal(isUsableIpv4('224.0.0.1'), false);
  assert.equal(isUsableIpv4('::1'), false);
  assert.equal(isUsableIpv4('abc.local'), false);
  assert.equal(isUsableIpv4(undefined), false);
});

test('local hosts start with loopback and add the route source IP towards the server', async () => {
  const seen = [];
  const route = async (dest) => { seen.push(dest); return '192.168.1.184'; };
  assert.deepEqual(await localHosts('198.44.159.43', { route }), ['127.0.0.1', '192.168.1.184']);
  // Unknown or bogus server address: falls back to a documentation address for the route lookup.
  assert.deepEqual(await localHosts('abc.local', { route }), ['127.0.0.1', '192.168.1.184']);
  assert.deepEqual(seen, ['198.44.159.43', '192.0.2.1']);
  assert.deepEqual(await localHosts('198.44.159.43', { route: async () => null }), ['127.0.0.1']);
  assert.deepEqual(await localHosts('198.44.159.43', { route: async () => '127.0.0.1' }), ['127.0.0.1']);
  assert.deepEqual(await localHosts('198.44.159.43', { route: async () => { throw new Error('x'); } }), ['127.0.0.1']);
});

test('route source IP is a usable address or null (no packet is sent)', async () => {
  const ip = await routeSourceIp('192.0.2.1');
  assert.ok(ip === null || isUsableIpv4(ip), String(ip));
  assert.equal(await routeSourceIp('192.0.2.1', { createSocket: () => { throw new Error('no udp'); } }), null);
});

test('hosts resolver answers null when the port is not served locally', async () => {
  const resolver = createLocalRtcHostsResolver({
    isLocalRtcPort: async (port) => port === 20208,
    hosts: async (serverIp) => ['127.0.0.1', serverIp === '198.44.159.43' ? '192.168.1.184' : 'x'],
  });
  assert.deepEqual(await resolver(20208, '198.44.159.43'), ['127.0.0.1', '192.168.1.184']);
  assert.equal(await resolver(20209, '198.44.159.43'), null);
});
