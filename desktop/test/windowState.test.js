'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { restoreBounds, normalizeWindowBounds, clampZoom, nextZoom, ZOOM_MAX, ZOOM_MIN } = require('../src/windowState');
const { shortcutFor } = require('../src/shortcuts');

const fhd = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const right = { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } };

test('saved bounds on a connected display are reused', () => {
  const saved = { x: 2000, y: 100, width: 1400, height: 900, maximized: true };
  assert.deepEqual(restoreBounds(saved, [fhd, right]), { x: 2000, y: 100, width: 1400, height: 900, maximized: true });
});

test('a monitor unplugged since: open centred (null)', () => {
  assert.equal(restoreBounds({ x: 2000, y: 100, width: 1400, height: 900 }, [fhd]), null);
});

test('too big for the display now: clamped to its work area and kept on it', () => {
  const r = restoreBounds({ x: 1500, y: -50, width: 2500, height: 1300 }, [fhd]);
  assert.deepEqual(r, { x: 0, y: 0, width: 1920, height: 1040, maximized: false });
});

test('partly off screen: pulled back so the title bar is reachable', () => {
  const r = restoreBounds({ x: 1700, y: 900, width: 1000, height: 700 }, [fhd]);
  assert.deepEqual([r.x, r.y], [920, 340]);
});

test('garbage in the file is ignored', () => {
  assert.equal(normalizeWindowBounds({ x: 'a', y: 0, width: 800, height: 600 }), null);
  assert.equal(normalizeWindowBounds({ x: 0, y: 0, width: 50, height: 600 }), null);
  assert.equal(restoreBounds(null, [fhd]), null);
});

test('zoom is clamped and stepped', () => {
  assert.equal(clampZoom(99), ZOOM_MAX);
  assert.equal(clampZoom(-99), ZOOM_MIN);
  assert.equal(clampZoom('x'), 0);
  assert.equal(nextZoom(0, 'in'), 0.5);
  assert.equal(nextZoom(0, 'out'), -0.5);
  assert.equal(nextZoom(ZOOM_MAX, 'in'), ZOOM_MAX);
  assert.equal(nextZoom(2, 'reset'), 0);
});

const key = (k, extra = {}) => ({ type: 'keyDown', key: k, code: '', ...extra });

test('shortcuts: zoom, full screen and reload', () => {
  assert.equal(shortcutFor(key('+', { control: true }), 'linux'), 'zoomIn');
  assert.equal(shortcutFor(key('=', { control: true }), 'linux'), 'zoomIn');
  assert.equal(shortcutFor(key('-', { control: true }), 'win32'), 'zoomOut');
  assert.equal(shortcutFor(key('0', { control: true }), 'linux'), 'zoomReset');
  assert.equal(shortcutFor(key('F11'), 'linux'), 'toggleFullscreen');
  assert.equal(shortcutFor(key('r', { control: true, code: 'KeyR' }), 'linux'), 'reload');
  assert.equal(shortcutFor(key('R', { control: true, shift: true, code: 'KeyR' }), 'linux'), 'reloadIgnoringCache');
  assert.equal(shortcutFor(key('F5'), 'linux'), 'reload');
  assert.equal(shortcutFor(key('+', { meta: true }), 'darwin'), 'zoomIn');
});

test('shortcuts: plain keys, key up and AltGr are left to the page', () => {
  assert.equal(shortcutFor(key('r'), 'linux'), null);
  assert.equal(shortcutFor(key('0'), 'linux'), null);
  assert.equal(shortcutFor({ ...key('+', { control: true }), type: 'keyUp' }, 'linux'), null);
  assert.equal(shortcutFor(key('0', { control: true, alt: true }), 'linux'), null);
  assert.equal(shortcutFor(key('+', { control: true }), 'darwin'), null);
});
