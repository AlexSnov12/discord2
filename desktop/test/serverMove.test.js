'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isServerMoveUrl, movedServerOrigin } = require('../src/serverMove');

const OLD = 'https://yo.example.com:18178';
const NEW = 'https://concord.example.com';

test('recognises only the move route of the configured server', () => {
  assert.equal(isServerMoveUrl(`${OLD}/api/server/move`, OLD), true);
  assert.equal(isServerMoveUrl(`${OLD}/api/server/move?x=1`, OLD), true);
  assert.equal(isServerMoveUrl(`${OLD}/api/server`, OLD), false);
  assert.equal(isServerMoveUrl(`https://otro.example.com/api/server/move`, OLD), false);
  assert.equal(isServerMoveUrl(`${OLD}/api/server/move`, null), false);
  assert.equal(isServerMoveUrl('no es una url', OLD), false);
});

test('adopts the origin a move lands on, and nothing else', () => {
  assert.equal(movedServerOrigin({ moveFrom: OLD, configuredOrigin: OLD, landedUrl: `${NEW}/` }), NEW);
  // No move in progress: a redirect elsewhere never changes the configured server (update feed).
  assert.equal(movedServerOrigin({ moveFrom: null, configuredOrigin: OLD, landedUrl: `${NEW}/` }), null);
  // Stayed on the same server (no PUBLIC_ORIGIN, or already there).
  assert.equal(movedServerOrigin({ moveFrom: OLD, configuredOrigin: OLD, landedUrl: `${OLD}/` }), null);
  // Never down to http, nor to a local page.
  assert.equal(movedServerOrigin({ moveFrom: OLD, configuredOrigin: OLD, landedUrl: 'http://concord.example.com/' }), null);
  assert.equal(movedServerOrigin({ moveFrom: OLD, configuredOrigin: OLD, landedUrl: 'file:///ui/index.html' }), null);
  // The configured server changed meanwhile (the user picked another): ignore the stale move.
  assert.equal(movedServerOrigin({ moveFrom: OLD, configuredOrigin: 'https://b.example.com', landedUrl: `${NEW}/` }), null);
});
