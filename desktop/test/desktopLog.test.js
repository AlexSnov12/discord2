'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { teeConsole, startupLine } = require('../src/desktopLog');
const { decideRendererRecovery } = require('../src/crashRecovery');

test('teeConsole copies log/warn/error to the file and keeps the originals', () => {
  const printed = [];
  const fake = {
    log: (...a) => printed.push(['log', ...a]),
    warn: (...a) => printed.push(['warn', ...a]),
    error: (...a) => printed.push(['error', ...a]),
  };
  const lines = [];
  const originals = teeConsole(fake, (l) => lines.push(l));
  fake.warn('[desktop] cannot reach', { code: 7 });
  fake.error(new Error('boom'));
  originals.error('engine line');
  assert.equal(printed.length, 3);
  assert.equal(lines[0], 'warn [desktop] cannot reach {"code":7}');
  assert.match(lines[1], /^error Error: boom/);
  assert.equal(lines.length, 2, 'the original functions do not write to the file');
});

test('teeConsole never throws when the file write fails', () => {
  const fake = { log() {}, warn() {}, error() {} };
  teeConsole(fake, () => {
    throw new Error('disk full');
  });
  assert.doesNotThrow(() => fake.error('x'));
});

test('startupLine says versions, OS, ozone and a disabled sandbox', () => {
  const line = startupLine({
    appVersion: '2.9.0',
    versions: { electron: '45.6.1', chrome: '142.0' },
    platform: 'linux',
    osRelease: '6.8.0',
    arch: 'x64',
    ozone: 'wayland',
    argv: ['/app', '--no-sandbox'],
    packaged: true,
  });
  assert.equal(line, 'Discord 2 desktop 2.9.0 · electron 45.6.1 · chrome 142.0 · linux 6.8.0 x64 · ozone wayland · NO SANDBOX');
});

test('renderer crash: reload, but at most 3 times in 2 minutes; never on a clean exit', () => {
  let history = [];
  for (let i = 0; i < 3; i += 1) {
    const r = decideRendererRecovery({ reason: 'crashed', history, now: 1000 + i });
    assert.equal(r.reload, true);
    history = r.history;
  }
  assert.equal(decideRendererRecovery({ reason: 'oom', history, now: 2000 }).reload, false);
  assert.equal(decideRendererRecovery({ reason: 'oom', history, now: 1000 + 121_000 }).reload, true, 'old crashes expire');
  assert.equal(decideRendererRecovery({ reason: 'clean-exit', history: [], now: 0 }).reload, false);
});
