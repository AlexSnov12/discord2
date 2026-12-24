'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  USER_DATA_DIR_NAME,
  pinUserDataPath,
  normalizeServerUrl,
  loadDesktopState,
  saveDesktopState,
  createStorageFlusher,
} = require('../src/persistence');

const ROOT = path.join(__dirname, '..');

test('userData folder name matches the packaged package.json name (where the login lives)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, USER_DATA_DIR_NAME);
  assert.equal(USER_DATA_DIR_NAME, 'discord2-desktop');
  // electron-builder does not inject productName into the packaged package.json; if someone adds
  // it here, Electron's default userData would move: pinUserDataPath keeps it, but flag it.
  assert.equal(pkg.productName, undefined);
});

test('electron-builder keeps app data on uninstall/update and a stable identity', () => {
  const yml = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
  assert.match(yml, /^appId: app\.discord2\.desktop$/m);
  assert.match(yml, /^productName: Discord2$/m);
  assert.match(yml, /^executableName: discord2$/m);
  assert.match(yml, /^\s+deleteAppDataOnUninstall: false$/m);
  assert.doesNotMatch(yml, /deleteAppDataOnUninstall: true/);
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');
  assert.match(main, /setAppUserModelId\('app\.discord2\.desktop'\)/);
});

test('pinUserDataPath sets <appData>/discord2-desktop only when it differs', () => {
  const calls = [];
  const paths = { appData: '/home/u/.config', userData: '/home/u/.config/Discord2' };
  const app = {
    getPath: (k) => paths[k],
    setPath: (k, v) => {
      calls.push([k, v]);
      paths[k] = v;
    },
  };
  assert.equal(pinUserDataPath(app, path.posix.join), '/home/u/.config/discord2-desktop');
  assert.deepEqual(calls, [['userData', '/home/u/.config/discord2-desktop']]);
  pinUserDataPath(app, path.posix.join);
  assert.equal(calls.length, 1);
});

test('normalizeServerUrl accepts only https origins', () => {
  assert.equal(normalizeServerUrl('https://disc2.duckdns.org:18178/rooms/x?y#z'), 'https://disc2.duckdns.org:18178');
  assert.equal(normalizeServerUrl('http://disc2.duckdns.org'), null);
  assert.equal(normalizeServerUrl('https://user:pw@host'), null);
  assert.equal(normalizeServerUrl('javascript:alert(1)'), null);
  assert.equal(normalizeServerUrl(42), null);
});

test('desktop state round-trips through desktop-state.json and tolerates garbage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2-state-'));
  try {
    assert.deepEqual(loadDesktopState(dir), { serverUrl: null, window: null, zoom: 0 });
    assert.equal(saveDesktopState(dir, { serverUrl: 'https://disc2.duckdns.org:18178/' }), true);
    assert.deepEqual(loadDesktopState(dir), { serverUrl: 'https://disc2.duckdns.org:18178', window: null, zoom: 0 });
    const win = { x: 10, y: 20, width: 1000, height: 700, maximized: true };
    saveDesktopState(dir, { serverUrl: 'https://a.example', window: win, zoom: 1.5, junk: 1 });
    assert.deepEqual(loadDesktopState(dir), { serverUrl: 'https://a.example', window: win, zoom: 1.5 });
    fs.writeFileSync(path.join(dir, 'desktop-state.json'), '{nope');
    assert.deepEqual(loadDesktopState(dir), { serverUrl: null, window: null, zoom: 0 });
    fs.writeFileSync(path.join(dir, 'desktop-state.json'), JSON.stringify({ serverUrl: 'http://evil' }));
    assert.deepEqual(loadDesktopState(dir), { serverUrl: null, window: null, zoom: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('storage flusher debounces and flushes cookies + DOM storage', () => {
  const calls = [];
  const timers = [];
  const ses = {
    flushStorageData: () => calls.push('storage'),
    cookies: { flushStore: () => (calls.push('cookies'), Promise.resolve()) },
  };
  const flusher = createStorageFlusher(ses, {
    delayMs: 10,
    setTimer: (fn) => (timers.push(fn), timers.length),
    clearTimer: () => {},
  });
  flusher.schedule();
  flusher.schedule();
  assert.equal(timers.length, 1);
  timers[0]();
  assert.deepEqual(calls, ['storage', 'cookies']);
  flusher.schedule();
  flusher.flushNow();
  assert.deepEqual(calls, ['storage', 'cookies', 'storage', 'cookies']);
});

test('storage flusher survives a session without the flush APIs', () => {
  const flusher = createStorageFlusher({}, { setTimer: () => 1, clearTimer: () => {} });
  assert.doesNotThrow(() => flusher.flushNow());
});
