'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  cachedLocalServer,
  hostResolverRule,
  loadLocalServerCache,
  mappableServer,
  isDisabled,
  probeLocalServer,
  saveLocalServerCache,
} = require('../src/localServer');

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

test('cachedLocalServer maps the host only when the last probe found it local', () => {
  const url = 'https://disc2.duckdns.org:18178';
  assert.equal(cachedLocalServer(url, 'disc2.duckdns.org', { env: {} }), 'disc2.duckdns.org');
  assert.equal(cachedLocalServer(url, null, { env: {} }), null);
  assert.equal(cachedLocalServer(url, 'yo.example.com', { env: {} }), null, 'another server was cached');
  assert.equal(cachedLocalServer(url, 'disc2.duckdns.org', { env: { DISCORD2_LOCAL_SERVER: '0' } }), null);
  assert.equal(cachedLocalServer('https://10.0.0.1', '10.0.0.1', { env: {} }), null);
  assert.equal(hostResolverRule('disc2.duckdns.org'), 'MAP disc2.duckdns.org 127.0.0.1');
});

test('the cache file round-trips and ignores junk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2-local-'));
  try {
    assert.equal(loadLocalServerCache(dir), null);
    assert.equal(saveLocalServerCache(dir, 'disc2.duckdns.org'), true);
    assert.equal(loadLocalServerCache(dir), 'disc2.duckdns.org');
    saveLocalServerCache(dir, null);
    assert.equal(loadLocalServerCache(dir), null);
    fs.writeFileSync(path.join(dir, 'local-server.json'), '{"host":"a b/c"}');
    assert.equal(loadLocalServerCache(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeTls(behaviour) {
  return (opts) => {
    const sock = new EventEmitter();
    sock.opts = opts;
    sock.authorized = behaviour === 'ok';
    sock.setTimeout = (ms, cb) => {
      if (behaviour === 'hang') setImmediate(cb);
    };
    sock.destroy = () => undefined;
    setImmediate(() => {
      if (behaviour === 'ok' || behaviour === 'badcert') sock.emit('secureConnect');
      else if (behaviour === 'refused') sock.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      else if (behaviour === 'reset') sock.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    });
    return sock;
  };
}

test('probeLocalServer: local only with a valid certificate for the domain on loopback', async () => {
  const url = 'https://disc2.duckdns.org:18178';
  let seen = null;
  const spy = (opts) => {
    seen = opts;
    return fakeTls('ok')(opts);
  };
  assert.equal(await probeLocalServer(url, { env: {}, connect: spy }), 'local');
  assert.deepEqual(
    { host: seen.host, port: seen.port, servername: seen.servername, rejectUnauthorized: seen.rejectUnauthorized },
    { host: '127.0.0.1', port: 18178, servername: 'disc2.duckdns.org', rejectUnauthorized: true },
  );
  assert.equal(await probeLocalServer(url, { env: {}, connect: fakeTls('badcert') }), 'other');
  assert.equal(await probeLocalServer(url, { env: {}, connect: fakeTls('refused') }), 'refused');
  assert.equal(await probeLocalServer(url, { env: {}, connect: fakeTls('reset') }), 'other');
  assert.equal(await probeLocalServer(url, { env: {}, connect: fakeTls('hang') }), 'other');
  assert.equal(await probeLocalServer(url, { env: { DISCORD2_LOCAL_SERVER: 'off' }, connect: fakeTls('ok') }), 'n/a');
  assert.equal(await probeLocalServer('https://192.168.1.2', { env: {}, connect: fakeTls('ok') }), 'n/a');
});

test('the real probe answers fast when nothing listens on the port', async () => {
  const started = Date.now();
  // Port 1 on loopback: refused (or filtered) on any machine running the tests.
  const verdict = await probeLocalServer('https://example.invalid:1', { env: {} });
  assert.ok(verdict === 'refused' || verdict === 'other');
  assert.ok(Date.now() - started < 3000);
});
