'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { createUpdater } = require('../src/updater');

const SERVER = 'https://disc2.duckdns.org:18178';

/** Configures the server and lets its background check finish (no update). */
function connect(updater, autoUpdater) {
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
  autoUpdater.emit('update-not-available');
}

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

  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    cooldownMs: 60_000,
    now: () => currentTime,
  });

  updater.setServer({ configuredOrigin: 'https://disc2.duckdns.org:18178/', visitedOrigin: 'https://disc2.duckdns.org:18178' });
  assert.deepEqual(autoUpdater.feedConfigs, [
    { provider: 'generic', url: 'https://disc2.duckdns.org:18178/download' },
  ]);
  assert.equal(autoUpdater.autoDownload, true);
  // Only after a downloaded installer passes the signature check.
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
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
    platform: 'win32',
    verifyInstaller: async () => null,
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

test('during a call the update waits for quit: a notice, never the restart dialog', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const notices = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    notify: (title, body) => notices.push(body),
    isInCall: () => true,
  });

  updater.init();
  autoUpdater.emit('update-downloaded', { version: '2.5.0' });
  await new Promise((r) => setImmediate(r));

  assert.equal(dialogs.length, 0);
  assert.equal(autoUpdater.quitAndInstallCount, 0);
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  assert.match(notices[0], /2\.5\.0 se instalará al cerrar/);
});

test('dialogs use the visible name Concord, not «Discord 2»', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: {
      showMessageBox: async (opts) => {
        dialogs.push(opts);
        return { response: 1 };
      },
    },
    getMainWindow: () => null,
    autoUpdater,
  });

  updater.init();
  autoUpdater.emit('update-downloaded', { version: '3.0.0' });
  await new Promise((r) => setImmediate(r));
  assert.equal(dialogs[0].message, 'Se descargó Concord v3.0.0.');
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...ui.deps,
  });

  connect(updater, autoUpdater);
  await updater.checkNow({ interactive: true });
  assert.equal(ui.statuses.at(-1), 'Buscando actualizaciones…');
  autoUpdater.emit('checking-for-update');
  assert.equal(ui.statuses.at(-1), 'Buscando actualizaciones…');

  autoUpdater.emit('update-available', { version: '2.5.1' });
  assert.deepEqual(ui.notifications, [
    { title: 'Actualización disponible', body: 'Descargando la versión 2.5.1 de Concord…' },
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...ui.deps,
  });
  connect(updater, autoUpdater);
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...makeUiSpy().deps,
  });
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...makeUiSpy().deps,
  });
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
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
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    ...ui.deps,
  });
  connect(updater, autoUpdater);
  await updater.checkNow({ interactive: true });
  assert.equal(ui.statuses.at(-1), null);
  assert.equal(updater.getStatus(), null);
});

test('a failing UI callback never breaks the updater', async () => {
  const autoUpdater = makeFakeAutoUpdater();
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    verifyInstaller: async () => null,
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

// --- Provenance (2.6.0): fixed feed + own Ed25519 signature --------------------------------

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signedMessage, verifyInstallerFile, verifyUpdateSignature } = require('../src/updateSignature');

const projectKeys = crypto.generateKeyPairSync('ed25519');
const foreignKeys = crypto.generateKeyPairSync('ed25519');
const PUBLIC = [projectKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')];

function sha512b64(buf) {
  return crypto.createHash('sha512').update(buf).digest('base64');
}
function signWith(privateKey, version, buf) {
  return crypto.sign(null, Buffer.from(signedMessage(version, sha512b64(buf))), privateKey).toString('base64');
}
function tempInstaller(content = 'MZ fake installer') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2-upd-'));
  const file = path.join(dir, 'Discord2 Setup 2.6.0.exe');
  fs.writeFileSync(file, content);
  return { file, buf: Buffer.from(content) };
}

function signedUpdater({ dialogs = [], logs = [] } = {}) {
  const autoUpdater = makeFakeAutoUpdater();
  autoUpdater.verifySignature = async () => null; // stands for NsisUpdater's own method
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response: 0 }) },
    getMainWindow: () => null,
    autoUpdater,
    log: (m) => logs.push(m),
    verifyInstaller: (args) => verifyInstallerFile({ ...args, publicKeys: PUBLIC }),
  });
  updater.init();
  return { autoUpdater, updater, dialogs, logs };
}

const flush = () => new Promise((r) => setTimeout(r, 200));

test('an installer signed with the project key is offered and installed', async () => {
  const { autoUpdater, dialogs } = signedUpdater();
  const { file, buf } = tempInstaller();
  autoUpdater.emit('update-downloaded', { version: '2.6.0', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.0', buf) });
  await flush();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Actualización lista');
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(autoUpdater.quitAndInstallCount, 1);
});

for (const [name, makeInfo] of [
  ['signed with a foreign key', (file, buf) => ({ version: '2.6.0', downloadedFile: file, discord2Signature: signWith(foreignKeys.privateKey, '2.6.0', buf) })],
  ['without a signature', (file) => ({ version: '2.6.0', downloadedFile: file })],
  ['an old signed installer relabelled as a newer version', (file, buf) => ({ version: '9.9.9', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.0', buf) })],
  ['signed for other bytes (tampered installer)', (file) => ({ version: '2.6.0', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.0', Buffer.from('original')) })],
]) {
  test(`an installer ${name} is blocked: no prompt, no install on quit`, async () => {
    const { autoUpdater, dialogs, logs } = signedUpdater();
    const { file, buf } = tempInstaller();
    autoUpdater.emit('update-downloaded', makeInfo(file, buf));
    await flush();
    assert.equal(autoUpdater.quitAndInstallCount, 0);
    assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].title, 'Actualización bloqueada');
    assert.ok(logs.some((l) => l.includes('BLOCKED')));
  });
}

test('the NSIS download hook rejects a foreign signature and accepts ours', async () => {
  const { autoUpdater } = signedUpdater();
  const { file, buf } = tempInstaller();
  autoUpdater.emit('update-available', { version: '2.6.0', discord2Signature: signWith(foreignKeys.privateKey, '2.6.0', buf) });
  assert.match(await autoUpdater.verifySignature(file), /firma/);
  autoUpdater.emit('update-available', { version: '2.6.0', discord2Signature: signWith(projectKeys.privateKey, '2.6.0', buf) });
  assert.equal(await autoUpdater.verifySignature(file), null);
});

test('a verified update stops installing on quit when a newer, unverified one arrives', async () => {
  const { autoUpdater } = signedUpdater();
  const { file, buf } = tempInstaller();
  autoUpdater.emit('update-downloaded', { version: '2.6.0', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.0', buf) });
  await flush();
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  autoUpdater.emit('update-available', { version: '2.6.1' });
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
});

test('a redirect to another origin never becomes the feed and runs no check', () => {
  const autoUpdater = makeFakeAutoUpdater();
  const logs = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    log: (m) => logs.push(m),
  });
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: 'https://evil.example' });
  assert.deepEqual(autoUpdater.feedConfigs, []);
  assert.equal(autoUpdater.checkCount, 0);
  assert.ok(logs.some((l) => l.includes('evil.example')));
  // http:// is never a feed either.
  updater.setServer({ configuredOrigin: 'http://disc2.duckdns.org', visitedOrigin: 'http://disc2.duckdns.org' });
  assert.deepEqual(autoUpdater.feedConfigs, []);
});

test('changing server moves the feed only to the newly configured server', () => {
  const autoUpdater = makeFakeAutoUpdater();
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    log: () => {},
  });
  connect(updater, autoUpdater);
  // The window lands on another server without the user picking it: feed stays.
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: 'https://other.example' });
  assert.deepEqual(autoUpdater.feedConfigs.map((c) => c.url), [`${SERVER}/download`]);
  // The user picks another server in the picker: the feed follows (its updates still need our signature).
  autoUpdater.autoInstallOnAppQuit = true;
  updater.setServer({ configuredOrigin: 'https://other.example', visitedOrigin: 'https://other.example' });
  assert.deepEqual(autoUpdater.feedConfigs.map((c) => c.url), [`${SERVER}/download`, 'https://other.example/download']);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false, 'an update from the previous server is not installed on quit');
});

test('verifyUpdateSignature rejects garbage and accepts any configured key', () => {
  const buf = Buffer.from('x');
  const sig = signWith(projectKeys.privateKey, '1.0.0', buf);
  assert.equal(verifyUpdateSignature({ version: '1.0.0', sha512: sha512b64(buf), signature: sig, publicKeys: ['bad', ...PUBLIC] }), true);
  assert.equal(verifyUpdateSignature({ version: '1.0.0', sha512: sha512b64(buf), signature: 'AAAA', publicKeys: PUBLIC }), false);
  assert.equal(verifyUpdateSignature({ version: '1.0.0', sha512: sha512b64(buf), signature: sig, publicKeys: [] }), false);
});

test('the shipped public key list is not empty', () => {
  const { UPDATE_PUBLIC_KEYS } = require('../src/updateKeys');
  assert.ok(UPDATE_PUBLIC_KEYS.length >= 1);
  for (const k of UPDATE_PUBLIC_KEYS) assert.equal(crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
});

test('release script: reads latest.yml, replaces the signature line, refuses a key the app does not trust', () => {
  const { readTopLevel, withSignature } = require('../../scripts/firmar-actualizacion');
  const yml = "version: 2.6.0\nfiles:\n  - url: Discord2 Setup 2.6.0.exe\n    sha512: abc\npath: Discord2 Setup 2.6.0.exe\nsha512: abc\nreleaseDate: '2026-12-09T10:00:00.000Z'\n";
  const top = readTopLevel(yml);
  assert.equal(top.version, '2.6.0');
  assert.equal(top.path, 'Discord2 Setup 2.6.0.exe');
  assert.equal(top.releaseDate, '2026-12-09T10:00:00.000Z');
  const once = withSignature(yml, 'SIG1');
  assert.equal(readTopLevel(withSignature(once, 'SIG2')).discord2Signature, 'SIG2');
  assert.equal((withSignature(once, 'SIG2').match(/discord2Signature/g) || []).length, 1);

  // Signing with a key that is not in updateKeys.js fails loudly and leaves latest.yml untouched.
  const { file, buf } = tempInstaller();
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, 'latest.yml'), yml.replace(/abc/g, sha512b64(buf)));
  const keyFile = path.join(dir, 'k.pem');
  fs.writeFileSync(keyFile, foreignKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const res = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'firmar-actualizacion.js'), dir], {
    env: { ...process.env, DISCORD2_UPDATE_KEY: keyFile },
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /no verifica/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'latest.yml'), 'utf8'), /discord2Signature/);
});

test('periodic checks: every 6 h and on resume, with the usual cooldown', async () => {
  const { EventEmitter: Emitter } = require('node:events');
  const { PERIODIC_CHECK_MS } = require('../src/updater');
  const autoUpdater = makeFakeAutoUpdater();
  let currentTime = 1_000_000;
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
    cooldownMs: 60_000,
    now: () => currentTime,
  });
  let tick = null;
  let intervalMs = null;
  const powerMonitor = new Emitter();
  const stop = updater.startPeriodicChecks({
    setIntervalFn: (fn, ms) => {
      tick = fn;
      intervalMs = ms;
      return 1;
    },
    clearIntervalFn: () => {
      tick = null;
    },
    powerMonitor,
  });
  assert.equal(intervalMs, PERIODIC_CHECK_MS);
  assert.equal(PERIODIC_CHECK_MS, 6 * 60 * 60 * 1000);

  tick();
  assert.equal(autoUpdater.checkCount, 0, 'no server configured yet: nothing to check');

  connect(updater, autoUpdater);
  assert.equal(autoUpdater.checkCount, 1);
  currentTime += 61_000;
  tick();
  assert.equal(autoUpdater.checkCount, 2);
  autoUpdater.emit('update-not-available');

  powerMonitor.emit('resume');
  assert.equal(autoUpdater.checkCount, 2, 'cooldown still applies');
  currentTime += 61_000;
  powerMonitor.emit('resume');
  assert.equal(autoUpdater.checkCount, 3);
  autoUpdater.emit('update-not-available');

  stop();
  assert.equal(powerMonitor.listenerCount('resume'), 0);
});

test('periodic checks do nothing when updates are inactive (unpackaged)', () => {
  const updater = createUpdater({
    app: { isPackaged: false },
    dialog: {},
    getMainWindow: () => null,
    autoUpdater: makeFakeAutoUpdater(),
  });
  let started = false;
  updater.startPeriodicChecks({ setIntervalFn: () => (started = true) });
  assert.equal(started, false);
});

function windowsUpdater({ env = {}, log = () => {} } = {}) {
  const autoUpdater = makeFakeAutoUpdater();
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'win32',
    env,
    log,
    verifyInstaller: async () => null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    getMainWindow: () => null,
    autoUpdater,
  });
  return { autoUpdater, updater };
}

test('Windows: differential download is on by default, off with DISCORD2_UPDATE_FULL_DOWNLOAD=1', () => {
  const on = windowsUpdater();
  on.updater.init();
  assert.equal(on.autoUpdater.disableDifferentialDownload, false);

  const off = windowsUpdater({ env: { DISCORD2_UPDATE_FULL_DOWNLOAD: 'true' } });
  off.updater.init();
  assert.equal(off.autoUpdater.disableDifferentialDownload, true);
});

test('electron-updater messages reach our log (debug dropped, a broken log never throws)', () => {
  const lines = [];
  const { autoUpdater, updater } = windowsUpdater({ log: (m) => lines.push(m) });
  updater.init();
  autoUpdater.logger.info('Download block maps (old: a, new: b)');
  autoUpdater.logger.error(new Error('Cannot download differentially, fallback to full download'));
  autoUpdater.logger.debug('noise');
  assert.equal(lines[0], '[updater:lib] Download block maps (old: a, new: b)');
  assert.match(lines[1], /^\[updater:lib\] error: Error: Cannot download differentially/);
  assert.equal(lines.length, 2);

  const broken = windowsUpdater({ log: () => { throw new Error('disk full'); } });
  broken.updater.init();
  assert.doesNotThrow(() => broken.autoUpdater.logger.warn('x'));
});
