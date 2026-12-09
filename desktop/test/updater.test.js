'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createUpdater } = require('../src/updater');

function makeFakeAutoUpdater() {
  const emitter = new EventEmitter();
  emitter.autoDownload = false;
  emitter.autoInstallOnAppQuit = false;
  emitter.feedConfigs = [];
  emitter.checkCount = 0;
  emitter.quitAndInstallCount = 0;
  emitter.setFeedURL = (cfg) => {
    emitter.feedConfigs.push(cfg);
  };
  emitter.checkForUpdates = () => {
    emitter.checkCount += 1;
    return Promise.resolve();
  };
  emitter.quitAndInstall = () => {
    emitter.quitAndInstallCount += 1;
  };
  return emitter;
}

test('does nothing when app is not packaged', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const updater = createUpdater({
    app: { isPackaged: false },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
  });

  updater.setServerOrigin('https://disc2.duckdns.org:18178');
  const ran = await updater.checkNow({ interactive: true });
  assert.equal(ran, false);
  assert.equal(autoUpdater.checkCount, 0);
  assert.equal(autoUpdater.feedConfigs.length, 0);
});

test('configures generic feed URL and respects cooldown for background checks', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  let currentTime = 1_000_000;
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    cooldownMs: 60_000,
    now: () => currentTime,
  });

  updater.setServerOrigin('https://disc2.duckdns.org:18178/');
  assert.deepEqual(autoUpdater.feedConfigs, [
    { provider: 'generic', url: 'https://disc2.duckdns.org:18178/download' },
  ]);
  assert.equal(autoUpdater.autoDownload, true);
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(autoUpdater.checkCount, 1);

  // Still checking until an event finishes; simulate update-not-available
  autoUpdater.emit('update-not-available');

  // Within cooldown, background check is skipped
  const skipped = await updater.checkNow({ interactive: false });
  assert.equal(skipped, false);
  assert.equal(autoUpdater.checkCount, 1);

  // Interactive check bypasses cooldown
  const forced = await updater.checkNow({ interactive: true });
  assert.equal(forced, true);
  assert.equal(autoUpdater.checkCount, 2);
});

test('prompts user on update-downloaded and restarts if accepted', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: {
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: 0 };
      },
    },
    getMainWindow: () => null,
    autoUpdater,
  });

  updater.init();
  autoUpdater.emit('update-downloaded', { version: '2.5.0' });
  await new Promise((r) => setImmediate(r));

  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].message, /2\.5\.0/);
  assert.equal(autoUpdater.quitAndInstallCount, 1);
});

test('dialogs use the visible brand name, not «Discord 2»', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  let name = 'Yo y los…';
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: {
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: 1 };
      },
    },
    getMainWindow: () => null,
    autoUpdater,
    getAppName: () => name,
  });

  updater.init();
  name = 'Yo y los Panas';
  autoUpdater.emit('update-downloaded', { version: '3.0.0' });
  await new Promise((r) => setImmediate(r));
  assert.equal(dialogs[0].message, 'Se descargó Yo y los Panas v3.0.0.');
  assert.doesNotMatch(dialogs[0].message, /discord/i);
});

function makeUiSpy() {
  const ui = { statuses: [], progress: [], notifications: [] };
  ui.deps = {
    onStatus: (t) => ui.statuses.push(t),
    onProgress: (v) => ui.progress.push(v),
    notify: (title, body) => ui.notifications.push({ title, body }),
    log: () => {},
  };
  return ui;
}

test('describeUpdaterStatus texts', () => {
  const { describeUpdaterStatus } = require('../src/updater');
  assert.equal(describeUpdaterStatus(null), null);
  assert.equal(describeUpdaterStatus({ phase: 'checking' }), 'Buscando actualizaciones…');
  assert.equal(
    describeUpdaterStatus({ phase: 'downloading', version: '2.5.1', percent: 42.7 }),
    'Descargando la versión 2.5.1… 42 %',
  );
  assert.equal(describeUpdaterStatus({ phase: 'downloading', version: null, percent: null }), 'Descargando la actualización…');
});

test('interactive check shows «Buscando…», then download notification, progress and cleanup', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const ui = makeUiSpy();
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    getAppName: () => 'Yo y los Panas',
    ...ui.deps,
  });

  await updater.checkNow({ interactive: true });
  assert.equal(ui.statuses.at(-1), 'Buscando actualizaciones…');
  autoUpdater.emit('checking-for-update');
  assert.equal(ui.statuses.at(-1), 'Buscando actualizaciones…');

  autoUpdater.emit('update-available', { version: '2.5.1' });
  assert.deepEqual(ui.notifications, [
    { title: 'Actualización disponible', body: 'Descargando la versión 2.5.1 de Yo y los Panas…' },
  ]);
  assert.equal(ui.progress.at(-1), 'indeterminate');
  assert.equal(ui.statuses.at(-1), 'Descargando la versión 2.5.1…');

  autoUpdater.emit('download-progress', { percent: 42.4 });
  assert.equal(ui.progress.at(-1), 0.424);
  assert.equal(ui.statuses.at(-1), 'Descargando la versión 2.5.1… 42 %');
  assert.equal(updater.getStatus().percent, 42.4);

  autoUpdater.emit('download-progress', { percent: 100 });
  autoUpdater.emit('update-downloaded', { version: '2.5.1' });
  assert.equal(ui.progress.at(-1), null);
  assert.equal(ui.statuses.at(-1), null);
  assert.equal(updater.getStatus(), null);
  // The same version is not notified twice.
  autoUpdater.emit('update-available', { version: '2.5.1' });
  assert.equal(ui.notifications.length, 1);
});

test('error clears the progress bar and the tooltip status', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const ui = makeUiSpy();
  const dialogs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...ui.deps,
  });
  await updater.checkNow({ interactive: true });
  autoUpdater.emit('update-available', { version: '2.5.1' });
  autoUpdater.emit('download-progress', { percent: 10 });
  autoUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
  assert.equal(ui.progress.at(-1), null);
  assert.equal(ui.statuses.at(-1), null);
  assert.equal(dialogs.at(-1).title, 'Error al buscar actualizaciones');
});

test('a click while a background download runs is answered, not ignored', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...makeUiSpy().deps,
  });
  updater.setServerOrigin('https://disc2.duckdns.org:18178');
  autoUpdater.emit('update-available', { version: '2.5.1' });
  autoUpdater.emit('download-progress', { percent: 55 });
  const ran = await updater.checkNow({ interactive: true });
  assert.equal(ran, false);
  assert.equal(autoUpdater.checkCount, 1);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].message, 'Descargando la versión 2.5.1… 55 %');
});

test('a click during a silent background check shows its result', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...makeUiSpy().deps,
  });
  updater.setServerOrigin('https://disc2.duckdns.org:18178');
  await updater.checkNow({ interactive: true });
  assert.equal(dialogs.length, 0);
  autoUpdater.emit('update-not-available');
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Sin actualizaciones');
});

test('checkForUpdates resolving null (updater disabled) does not stay «Buscando…»', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  autoUpdater.checkForUpdates = () => Promise.resolve(null);
  const ui = makeUiSpy();
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...ui.deps,
  });
  await updater.checkNow({ interactive: true });
  assert.equal(ui.statuses.at(-1), null);
  assert.equal(updater.getStatus(), null);
});

test('a failing UI callback never breaks the updater', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const updater = createUpdater({
    app: { isPackaged: true },
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    onProgress: () => {
      throw new Error('window destroyed');
    },
    log: () => {},
  });
  updater.init();
  assert.doesNotThrow(() => autoUpdater.emit('download-progress', { percent: 3 }));
});
