'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CONSENT_DENIED_CODE,
  createScreenShareConsent,
  describeSource,
  needsConsent,
  withPortalPicker,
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

test('only start_screen_share without a click needs confirmation, on every system', () => {
  assert.equal(needsConsent({ request: share(), userGesture: false }), true);
  assert.equal(needsConsent({ request: share(), userGesture: undefined }), true);
  assert.equal(needsConsent({ request: share(), userGesture: true }), false);
  assert.equal(needsConsent({ request: { method: 'stop_screen_share' }, userGesture: false }), false);
  assert.equal(needsConsent({ request: null, userGesture: false }), false);
});

test('Linux without a click: the portal picker opens (the remembered screen is not reused), no extra dialog', async () => {
  const { check, asked } = gate('linux', true);
  const order = share({ fps: 30, choose_source: false });
  const verdict = await check(order, false);
  assert.deepEqual(verdict, { request: { ...order, params: { fps: 30, choose_source: true } } });
  assert.deepEqual(asked, [], 'one confirmation: the portal');
  assert.equal(order.params.choose_source, false, 'the original order is not mutated');
  assert.deepEqual(withPortalPicker({ id: 1, method: 'start_screen_share' }).params, { choose_source: true });
});

test('Linux with a click: straight through, the remembered screen is reused', async () => {
  const { check, asked } = gate('linux', false);
  const order = share({ fps: 30 });
  assert.deepEqual(await check(order, true), { request: order });
  assert.deepEqual(asked, []);
});

test('a click from the page picker goes straight through (no second prompt)', async () => {
  const { check, asked } = gate('win32', false);
  const order = share({ source_id: 'window:42' });
  assert.deepEqual(await check(order, true), { request: order });
  assert.deepEqual(asked, []);
});

test('without a click it asks, naming the source, and shares only if accepted', async () => {
  const yes = gate('win32', true);
  assert.ok((await yes.check(share({ source_id: 'window:42' }), false)).request);
  assert.deepEqual(yes.asked, ['la ventana «Banco — Firefox»']);

  const no = gate('win32', false);
  const { denied } = await no.check(share({ source_id: 'display:1' }), false);
  assert.equal(denied.id, 7);
  assert.equal(denied.error.code, CONSENT_DENIED_CODE);
  assert.deepEqual(no.asked, ['la pantalla «DELL U2720Q»']);

  const broken = gate('win32', () => {
    throw new Error('dialog failed');
  });
  assert.ok((await broken.check(share(), false)).denied.error, 'a failing dialog never shares');
});

test('only one confirmation at a time: more orders while it is open are refused', async () => {
  let release;
  const { check, asked } = gate('win32', () => new Promise((resolve) => (release = resolve)));
  const first = check(share(), false);
  await new Promise((r) => setImmediate(r));
  const second = await check(share(), false);
  assert.ok(second.denied.error);
  assert.equal(asked.length, 1);
  release(true);
  assert.ok((await first).request);
  // Closed again: the next order may ask.
  release = undefined;
  const third = check(share(), false);
  await new Promise((r) => setImmediate(r));
  release(false);
  assert.ok((await third).denied.error);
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
  assert.ok((await check(share({ source_id: 'window:42' }), false)).request);
  assert.deepEqual(asked, ['una ventana']);
});
