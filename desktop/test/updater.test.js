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
