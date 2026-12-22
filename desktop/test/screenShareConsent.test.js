'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CONSENT_DENIED_CODE,
  createScreenShareConsent,
  describeSource,
  needsConsent,
} = require('../src/screenShareConsent');

const share = (params = {}) => ({ jsonrpc: '2.0', id: 7, method: 'start_screen_share', params });
const sources = [
  { id: 'display:1', title: 'DELL U2720Q', kind: 'display' },
  { id: 'window:42', title: 'Banco — Firefox', kind: 'window' },
];

function gate(platform, answer) {
  const asked = [];
  const check = createScreenShareConsent({
    platform,
    ask: async (label) => (asked.push(label), typeof answer === 'function' ? answer() : answer),
    listSources: async () => sources,
  });
  return { check, asked };
}

test('only start_screen_share without a click needs confirmation, and never on Linux', () => {
  assert.equal(needsConsent({ request: share(), userGesture: false, platform: 'win32' }), true);
  assert.equal(needsConsent({ request: share(), userGesture: undefined, platform: 'darwin' }), true);
  assert.equal(needsConsent({ request: share(), userGesture: true, platform: 'win32' }), false);
  assert.equal(needsConsent({ request: share(), userGesture: false, platform: 'linux' }), false, 'portal asks');
  assert.equal(needsConsent({ request: { method: 'stop_screen_share' }, userGesture: false, platform: 'win32' }), false);
  assert.equal(needsConsent({ request: null, userGesture: false, platform: 'win32' }), false);
});

test('a click from the page picker goes straight through (no second prompt)', async () => {
  const { check, asked } = gate('win32', false);
  assert.equal(await check(share({ source_id: 'window:42' }), true), null);
  assert.deepEqual(asked, []);
});

test('without a click it asks, naming the source, and shares only if accepted', async () => {
  const yes = gate('win32', true);
  assert.equal(await yes.check(share({ source_id: 'window:42' }), false), null);
  assert.deepEqual(yes.asked, ['la ventana «Banco — Firefox»']);

  const no = gate('win32', false);
  const denied = await no.check(share({ source_id: 'display:1' }), false);
  assert.equal(denied.id, 7);
  assert.equal(denied.error.code, CONSENT_DENIED_CODE);
  assert.deepEqual(no.asked, ['la pantalla «DELL U2720Q»']);

  const broken = gate('win32', () => {
    throw new Error('dialog failed');
  });
  assert.ok((await broken.check(share(), false)).error, 'a failing dialog never shares');
});

test('only one confirmation at a time: more orders while it is open are refused', async () => {
  let release;
  const { check, asked } = gate('win32', () => new Promise((resolve) => (release = resolve)));
  const first = check(share(), false);
  await new Promise((r) => setImmediate(r));
  const second = await check(share(), false);
  assert.ok(second.error);
  assert.equal(asked.length, 1);
  release(true);
  assert.equal(await first, null);
  // Closed again: the next order may ask.
  release = undefined;
  const third = check(share(), false);
  await new Promise((r) => setImmediate(r));
  release(false);
  assert.ok((await third).error);
  assert.equal(asked.length, 2);
});

test('labels fall back when the source is unknown or the list fails', async () => {
  assert.equal(describeSource(undefined, sources), 'la pantalla principal');
  assert.equal(describeSource('window:9', []), 'una ventana');
  assert.equal(describeSource('display:9', null), 'una pantalla');
  const asked = [];
  const check = createScreenShareConsent({
    platform: 'win32',
    ask: async (label) => (asked.push(label), true),
    listSources: async () => {
      throw new Error('engine down');
    },
  });
  assert.equal(await check(share({ source_id: 'window:42' }), false), null);
  assert.deepEqual(asked, ['una ventana']);
});
