'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseDisplaySource, choicesFrom, MAX_CHOICES } = require('../src/displaySource');

const screen = { id: 'screen:0:0', name: 'Entire screen' };
const win = { id: 'window:42:0', name: 'Firefox' };

test('without a choice nothing is shared (cancel / closed dialog / no picker)', async () => {
  assert.equal(await chooseDisplaySource({ sources: [screen, win], ask: async () => 2 }), null, 'Cancelar button');
  assert.equal(await chooseDisplaySource({ sources: [screen, win], ask: async () => -1 }), null);
  assert.equal(await chooseDisplaySource({ sources: [screen, win], ask: async () => undefined }), null);
  assert.equal(await chooseDisplaySource({ sources: [screen, win], ask: async () => { throw new Error('x'); } }), null);
  assert.equal(await chooseDisplaySource({ sources: [screen, win] }), null);
  assert.equal(await chooseDisplaySource({ sources: [], ask: async () => 0 }), null);
});

test('a single source is never taken silently unless the OS picker chose it', async () => {
  let asked = 0;
  const ask = async () => (asked++, -1);
  assert.equal(await chooseDisplaySource({ sources: [screen], ask }), null);
  assert.equal(asked, 1);
  assert.equal(await chooseDisplaySource({ sources: [screen], systemPicked: true, ask }), screen);
  assert.equal(asked, 1);
});

test('shares exactly what the user clicked, screens listed first', async () => {
  let labels;
  const picked = await chooseDisplaySource({ sources: [win, screen], ask: async (l) => ((labels = l), 1) });
  assert.equal(picked, win);
  assert.deepEqual(labels, ['Pantalla: Entire screen', 'Ventana: Firefox']);
});

test('the list is capped for the dialog', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `window:${i}:0`, name: `W${i}` }));
  assert.equal(choicesFrom(many).length, MAX_CHOICES);
});
