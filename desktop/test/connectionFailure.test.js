'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isConnectionFailure, isServerDownStatus, describeLoadError } = require('../src/connectionFailure');

test('a failed main-frame load of the server shows the offline page; aborts and subframes do not', () => {
  assert.equal(isConnectionFailure({ errorCode: -102, isMainFrame: true, url: 'https://disc2.duckdns.org:18178/' }), true);
  assert.equal(isConnectionFailure({ errorCode: -3, isMainFrame: true, url: 'https://disc2.duckdns.org:18178/' }), false);
  assert.equal(isConnectionFailure({ errorCode: -102, isMainFrame: false, url: 'https://disc2.duckdns.org:18178/' }), false);
  assert.equal(isConnectionFailure({ errorCode: -6, isMainFrame: true, url: 'file:///app/ui/index.html' }), false);
});

test('502/503/504 from the proxy count as «server down»', () => {
  assert.equal(isServerDownStatus(502), true);
  assert.equal(isServerDownStatus(504), true);
  assert.equal(isServerDownStatus(200), false);
  assert.equal(isServerDownStatus(404), false);
});

test('net errors get a readable Spanish reason', () => {
  assert.match(describeLoadError(-105), /DNS/);
  assert.match(describeLoadError(-102), /rechazó/);
  assert.match(describeLoadError(-118), /Tiempo/);
  assert.match(describeLoadError(-202), /certificado/i);
  assert.equal(describeLoadError(-999, 'ERR_FOO'), 'Error de red: ERR_FOO');
});
