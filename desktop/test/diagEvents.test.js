'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createDiagEvents } = require('../src/diagEvents');
const { createUpdater } = require('../src/updater');

test('diag events wait for the page, then go live, and wait again after a reload', () => {
  const sent = [];
  const diag = createDiagEvents({ send: (e) => sent.push(e), max: 3, now: () => 5 });
  diag.report('actualizacion', 'update_available', { to: '2.15.0' });
  assert.equal(sent.length, 0);
  assert.deepEqual(diag.drain(), [{ t: 5, area: 'actualizacion', ev: 'update_available', lvl: 'info', d: { to: '2.15.0' } }]);
  diag.report('actualizacion', 'update_downloaded', null, 'warn');
  assert.deepEqual(sent, [{ t: 5, area: 'actualizacion', ev: 'update_downloaded', lvl: 'warn' }]);
  diag.pageLoading();
  for (let i = 0; i < 5; i += 1) diag.report('app', `e${i}`);
  assert.equal(diag.size, 3);
  assert.deepEqual(diag.drain().map((e) => e.ev), ['e2', 'e3', 'e4']);
});

test('a failing send keeps the event waiting', () => {
  const diag = createDiagEvents({ send: () => { throw new Error('no page'); } });
  diag.drain();
  diag.report('app', 'x');
  assert.equal(diag.size, 1);
});

function fakeAutoUpdater() {
  const e = new EventEmitter();
  e.setFeedURL = () => {};
  e.checkForUpdates = () => Promise.resolve();
  e.quitAndInstall = () => {};
  return e;
}

test('updater reports a differential download, a fallback and errors', async () => {
  const events = [];
  const autoUpdater = fakeAutoUpdater();
  let t = 1000;
  const updater = createUpdater({
    app: { isPackaged: true, getVersion: () => '2.14.0' },
    platform: 'win32',
    env: {},
    now: () => t,
    log: () => {},
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    report: (ev, fields, level) => events.push([ev, fields, level]),
  });
  updater.init();

  autoUpdater.emit('update-available', { version: '2.15.0' });
  autoUpdater.logger.info('Download block maps (old: "a", new: b)');
  t += 12_000;
  autoUpdater.emit('update-downloaded', { version: '2.15.0', downloadedFile: 'x.exe' });
  assert.deepEqual(events[0], ['update_available', { from: '2.14.0', to: '2.15.0', fullOnly: false }, 'info']);
  assert.deepEqual(events[1], ['update_downloaded', { to: '2.15.0', secs: 12, differential: true, fallback: undefined }, 'info']);

  autoUpdater.emit('update-available', { version: '2.15.1' });
  autoUpdater.logger.info('Download block maps (old: "a", new: b)');
  autoUpdater.logger.error('Cannot download differentially, fallback to full download: Error: 404 Not Found\n at x');
  autoUpdater.emit('update-downloaded', { version: '2.15.1', downloadedFile: 'x.exe' });
  assert.deepEqual(events[3], ['differential_failed', { to: '2.15.1', reason: 'Error: 404 Not Found' }, 'warn']);
  assert.equal(events[4][0], 'update_downloaded');
  assert.equal(events[4][1].differential, false);
  assert.equal(events[4][1].fallback, 'Error: 404 Not Found');

  autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
  assert.deepEqual(events.at(-1), ['update_error', { msg: 'net::ERR_INTERNET_DISCONNECTED', downloading: false }, 'error']);
});

test('nativeExitFields: seconds alive, restart flag and Windows crash codes in hex', () => {
  const { nativeExitFields } = require('../src/diagEvents');
  assert.deepEqual(nativeExitFields({ code: 3221225477, signal: null, uptimeMs: 299_600, restarts: 0, willRestart: true }), {
    code: 3221225477,
    signal: null,
    uptimeS: 300,
    restarts: 0,
    restart: true,
    codeHex: '0xC0000005',
  });
  assert.deepEqual(nativeExitFields({ code: null, signal: 'SIGSEGV', uptimeMs: 4000, restarts: 2, willRestart: false }), {
    code: null,
    signal: 'SIGSEGV',
    uptimeS: 4,
    restarts: 2,
    restart: false,
  });
  assert.equal(nativeExitFields({ code: 1 }).codeHex, undefined);
});
