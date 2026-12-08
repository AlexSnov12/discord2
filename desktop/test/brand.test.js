'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FALLBACK_APP_NAME, appNameFromTitle } = require('../src/brand');

test('takes the visible name from the page title', () => {
  assert.equal(appNameFromTitle('Yo y los Panas — Voz, streaming y co-watching'), 'Yo y los Panas');
  assert.equal(appNameFromTitle('Yo y los Compas del Barrio — Voz'), 'Yo y los Compas del Barrio');
  assert.equal(appNameFromTitle('Yo y los… — Conectar al servidor'), 'Yo y los…');
});

test('falls back to the fixed name and never shows «Discord 2»', () => {
  assert.equal(FALLBACK_APP_NAME, 'Yo y los…');
  for (const bad of [undefined, null, '', '   ', ' — algo', 42]) {
    assert.equal(appNameFromTitle(bad), FALLBACK_APP_NAME);
  }
  assert.doesNotMatch(FALLBACK_APP_NAME, /discord/i);
});

test('caps very long titles', () => {
  const name = appNameFromTitle('x'.repeat(200));
  assert.equal(name.length, 80);
  assert.ok(name.endsWith('…'));
});
