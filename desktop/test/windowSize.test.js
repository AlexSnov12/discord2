'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mainWindowSize } = require('../src/windowSize');

test('big screens keep 1280×800 and the usual minimum', () => {
  assert.deepEqual(mainWindowSize({ width: 1920, height: 1040 }), { width: 1280, height: 800, minWidth: 940, minHeight: 560 });
});

test('a 1366×768 laptop at 100 % gets a window that fits its work area', () => {
  const s = mainWindowSize({ width: 1366, height: 728 });
  assert.equal(s.width, 1256);
  assert.ok(s.height <= 728 * 0.92);
  assert.equal(s.minHeight, 560);
});

test('at 150 % (911×472 DIP) even the minimum shrinks to fit', () => {
  const s = mainWindowSize({ width: 911, height: 472 });
  assert.ok(s.width <= 911 && s.height <= 472);
  assert.ok(s.minWidth <= s.width && s.minHeight <= s.height);
});

test('no screen information: the old fixed size', () => {
  assert.deepEqual(mainWindowSize(null), { width: 1280, height: 800, minWidth: 940, minHeight: 560 });
});
