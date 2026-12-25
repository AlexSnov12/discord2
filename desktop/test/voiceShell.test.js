'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VoiceHotkeys, createMentionBadge, redDotBitmap, clampBadge } = require('../src/voiceShell');

function fakeShortcuts(taken = []) {
  const active = new Map();
  return {
    active,
    register(accel, cb) {
      if (taken.includes(accel) || active.has(accel)) return false;
      active.set(accel, cb);
      return true;
    },
    unregister(accel) {
      active.delete(accel);
    },
  };
}

test('voice hotkeys: registers valid ones, reports the taken ones and clears them', () => {
  const gs = fakeShortcuts(['Ctrl+Shift+D']);
  const pressed = [];
  const hk = new VoiceHotkeys({ globalShortcut: gs, onHotkey: (n) => pressed.push(n) });
  assert.deepEqual(hk.set({ mute: 'ctrl+shift+m', deafen: 'Ctrl+Shift+D' }), { mute: false, deafen: false });
  assert.deepEqual(hk.set({ mute: 'Ctrl+Shift+M', deafen: 'Ctrl+Shift+D' }), { mute: true, deafen: false });
  gs.active.get('Ctrl+Shift+M')();
  assert.deepEqual(pressed, ['mute']);
  // A plain letter would swallow keys in games: refused.
  assert.deepEqual(hk.set({ mute: 'M', deafen: '' }), { mute: false, deafen: false });
  assert.equal(gs.active.size, 0);
  // So would Shift+letter (a capital letter in any app).
  assert.deepEqual(hk.set({ mute: 'Shift+M', deafen: '' }), { mute: false, deafen: false });
  assert.equal(gs.active.size, 0);
  hk.set({ mute: 'Alt+M', deafen: 'Alt+M' });
  assert.deepEqual([...gs.active.keys()], ['Alt+M']);
  assert.equal(hk.inCall, true);
  hk.set(null);
  assert.equal(gs.active.size, 0);
  assert.equal(hk.inCall, false);
  hk.set({ mute: '', deafen: '' });
  assert.equal(hk.inCall, true, 'joining a call with no shortcuts still counts as in a call');
});

test('mention badge: count on Linux, overlay dot and flash on Windows', () => {
  const calls = [];
  const win = {
    isDestroyed: () => false,
    isFocused: () => false,
    setOverlayIcon: (img, desc) => calls.push(['overlay', img, desc]),
    flashFrame: (on) => calls.push(['flash', on]),
  };
  const linux = createMentionBadge({ app: { setBadgeCount: (n) => calls.push(['badge', n]) }, platform: 'linux', getWindow: () => win, dotIcon: () => 'dot' });
  linux.set(2);
  linux.set(2);
  linux.set(0);
  assert.deepEqual(calls, [['badge', 2], ['flash', true], ['badge', 0]]);
  calls.length = 0;
  const windows = createMentionBadge({ app: {}, platform: 'win32', getWindow: () => win, dotIcon: () => 'dot' });
  windows.set(3);
  windows.set(0);
  assert.deepEqual(calls, [['overlay', 'dot', '3 mensajes sin leer'], ['flash', true], ['overlay', null, '']]);
  assert.equal(clampBadge(500), 99);
  assert.equal(clampBadge('x'), 0);
});

test('red dot bitmap: opaque centre, transparent corner', () => {
  const b = redDotBitmap(16);
  assert.equal(b.length, 16 * 16 * 4);
  assert.equal(b[(8 * 16 + 8) * 4 + 3], 255);
  assert.equal(b[3], 0);
});

test('keep awake: one blocker while a stream is on screen, released after', () => {
  const { createKeepAwake } = require('../src/voiceShell');
  const started = new Set();
  let next = 1;
  const powerSaveBlocker = {
    start: (type) => {
      assert.equal(type, 'prevent-display-sleep');
      started.add(next);
      return next++;
    },
    stop: (id) => started.delete(id),
    isStarted: (id) => started.has(id),
  };
  const k = createKeepAwake({ powerSaveBlocker });
  assert.equal(k.set(true), true);
  assert.equal(k.set(true), true);
  assert.equal(started.size, 1);
  assert.equal(k.set(false), false);
  assert.equal(started.size, 0);
  assert.equal(k.set('yes'), false);
});
