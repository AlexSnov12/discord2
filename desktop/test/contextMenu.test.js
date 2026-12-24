'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { contextMenuTemplate, pickSpellcheckLanguages } = require('../src/contextMenu');

function recorder() {
  const calls = [];
  const actions = new Proxy({}, { get: (_t, name) => (...args) => calls.push([name, ...args]) });
  return { calls, actions };
}
const safe = (url) => /^(https?:|mailto:)/.test(url);
const labels = (tpl) => tpl.map((i) => (i.type === 'separator' ? '—' : i.label));

test('nothing to offer: no menu', () => {
  const { actions } = recorder();
  assert.deepEqual(contextMenuTemplate({ isEditable: false, selectionText: '' }, { actions, isSafeExternalUrl: safe }), []);
});

test('misspelled word: suggestions first, then add to dictionary and the edit items', () => {
  const { calls, actions } = recorder();
  const tpl = contextMenuTemplate(
    {
      isEditable: true,
      misspelledWord: 'ola',
      dictionarySuggestions: ['hola', 'ole'],
      editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true, canUndo: true, canRedo: false },
    },
    { actions, isSafeExternalUrl: safe },
  );
  assert.deepEqual(labels(tpl), [
    'hola', 'ole', 'Añadir al diccionario', '—', 'Deshacer', 'Rehacer', '—', 'Cortar', 'Copiar', 'Pegar', 'Seleccionar todo',
  ]);
  tpl[0].click();
  tpl[2].click();
  assert.deepEqual(calls, [['replaceMisspelling', 'hola'], ['addToDictionary', 'ola']]);
  assert.equal(tpl.find((i) => i.role === 'cut').enabled, false);
  assert.equal(tpl.find((i) => i.role === 'paste').enabled, true);
  assert.equal(tpl.find((i) => i.role === 'redo').enabled, false);
});

test('misspelled word without suggestions says so', () => {
  const { actions } = recorder();
  const tpl = contextMenuTemplate({ isEditable: true, misspelledWord: 'xqzt', dictionarySuggestions: [] }, { actions, isSafeExternalUrl: safe });
  assert.equal(tpl[0].label, 'Sin sugerencias');
  assert.equal(tpl[0].enabled, false);
});

test('links: open only safe schemes, copy always', () => {
  const { calls, actions } = recorder();
  const tpl = contextMenuTemplate({ linkURL: 'https://example.com/x' }, { actions, isSafeExternalUrl: safe });
  assert.deepEqual(labels(tpl), ['Abrir enlace', 'Copiar enlace']);
  tpl[0].click();
  tpl[1].click();
  assert.deepEqual(calls, [['openLink', 'https://example.com/x'], ['copyLink', 'https://example.com/x']]);
  const js = contextMenuTemplate({ linkURL: 'javascript:alert(1)' }, { actions, isSafeExternalUrl: safe });
  assert.deepEqual(labels(js), ['Copiar enlace']);
});

test('images: copy at the click point and save only https/blob/data images', () => {
  const { calls, actions } = recorder();
  const tpl = contextMenuTemplate(
    { mediaType: 'image', hasImageContents: true, srcURL: 'https://srv/media/a.png', x: 10, y: 20 },
    { actions, isSafeExternalUrl: safe },
  );
  assert.deepEqual(labels(tpl), ['Copiar imagen', 'Guardar imagen como…']);
  tpl[0].click();
  tpl[1].click();
  assert.deepEqual(calls, [['copyImage', 10, 20], ['saveImage', 'https://srv/media/a.png']]);
  const file = contextMenuTemplate({ mediaType: 'image', srcURL: 'file:///etc/passwd' }, { actions, isSafeExternalUrl: safe });
  assert.deepEqual(labels(file), ['Copiar imagen']);
});

test('selected text outside a text box: just Copiar', () => {
  const { actions } = recorder();
  const tpl = contextMenuTemplate({ isEditable: false, selectionText: 'hola' }, { actions, isSafeExternalUrl: safe });
  assert.deepEqual(tpl, [{ label: 'Copiar', role: 'copy' }]);
});

test('spellcheck languages: Spanish once plus English, only if offered', () => {
  assert.deepEqual(pickSpellcheckLanguages(['en-US', 'es', 'es-ES', 'fr']), ['es', 'en-US']);
  assert.deepEqual(pickSpellcheckLanguages(['es-ES']), ['es-ES']);
  assert.deepEqual(pickSpellcheckLanguages(undefined), []);
});
