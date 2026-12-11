'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { detectLocalServer, hostResolverRule, mappableServer, isDisabled } = require('../src/localServer');

test('mappableServer only accepts https domain names', () => {
  assert.deepEqual(mappableServer('https://disc2.duckdns.org:18178/'), { host: 'disc2.duckdns.org', port: 18178 });
  assert.deepEqual(mappableServer('https://Example.com'), { host: 'example.com', port: 443 });
  assert.equal(mappableServer('http://disc2.duckdns.org:18178'), null);
  assert.equal(mappableServer('https://192.168.1.10:18178'), null);
  assert.equal(mappableServer('https://[::1]:18178'), null);
  assert.equal(mappableServer('https://localhost:18178'), null);
  assert.equal(mappableServer('not a url'), null);
  assert.equal(mappableServer(undefined), null);
});

test('isDisabled honours DISCORD2_LOCAL_SERVER', () => {
  assert.equal(isDisabled({}), false);
  assert.equal(isDisabled({ DISCORD2_LOCAL_SERVER: '0' }), true);
  assert.equal(isDisabled({ DISCORD2_LOCAL_SERVER: 'off' }), true);
  assert.equal(isDisabled({ DISCORD2_LOCAL_SERVER: '1' }), false);
});

test('detectLocalServer maps the host only when the probe succeeds', () => {
  const calls = [];
  const fake = (status) => (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { status };
  };
  const url = 'https://disc2.duckdns.org:18178';
  assert.equal(detectLocalServer(url, { env: {}, execPath: '/e', spawnSync: fake(0) }), 'disc2.duckdns.org');
  assert.deepEqual(calls[0].args.slice(-3), ['disc2.duckdns.org', '18178', '600']);
  assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(detectLocalServer(url, { env: {}, execPath: '/e', spawnSync: fake(1) }), null);
  assert.equal(detectLocalServer(url, { env: {}, execPath: '/e', spawnSync: fake(null) }), null);
  assert.equal(detectLocalServer(url, { env: { DISCORD2_LOCAL_SERVER: '0' }, spawnSync: fake(0) }), null);
  assert.equal(detectLocalServer('https://10.0.0.1', { env: {}, spawnSync: fake(0) }), null);
  assert.equal(hostResolverRule('disc2.duckdns.org'), 'MAP disc2.duckdns.org 127.0.0.1');
});

test('the real probe fails fast when nothing listens on the port', () => {
  const started = Date.now();
  // Port 1 on loopback: refused (or filtered) on any machine running the tests.
  assert.equal(detectLocalServer('https://example.invalid:1', { env: {}, spawnSync }), null);
  assert.ok(Date.now() - started < 3000);
});
