'use strict';

// Linux AppImage updates (2.6.1): latest-linux.yml, same signature gate as Windows, writable
// AppImage check, install + restart outside the AppImage mount.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');

const { createUpdater, appImageInstallBlocker } = require('../src/updater');
const { signedMessage, verifyInstallerFile } = require('../src/updateSignature');
const { appImageRelaunchCommand, relaunchAppImage } = require('../src/relaunch');
const { appImageName, linuxFeedYml, writeLinuxFeed } = require('../../scripts/generar-latest-linux');
const { resolveFeeds, signFeed, checkFeed, readTopLevel } = require('../../scripts/firmar-actualizacion');

const SERVER = 'https://disc2.duckdns.org:18178';
const projectKeys = crypto.generateKeyPairSync('ed25519');
const foreignKeys = crypto.generateKeyPairSync('ed25519');
const PUBLIC = [projectKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')];
// Margen amplio: la verificación de la firma lee el archivo y hace cripto; con el PC cargado
// (compilaciones en paralelo) 20 ms no bastaban y el test fallaba de forma intermitente.
const flush = () => new Promise((r) => setTimeout(r, 200));

function sha512b64(buf) {
  return crypto.createHash('sha512').update(buf).digest('base64');
}
function signWith(privateKey, version, buf) {
  return crypto.sign(null, Buffer.from(signedMessage(version, sha512b64(buf))), privateKey).toString('base64');
}
function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'd2-linux-upd-'));
}
function tempAppImage(version = '2.6.1', content = 'fake AppImage bytes') {
  const dir = tempDir();
  const file = path.join(dir, `Discord2-${version}.AppImage`);
  fs.writeFileSync(file, content);
  return { dir, file, buf: Buffer.from(content) };
}

function makeFakeAutoUpdater() {
  const emitter = new EventEmitter();
  emitter.autoDownload = false;
  emitter.autoInstallOnAppQuit = false;
  emitter.feedConfigs = [];
  emitter.checkCount = 0;
  emitter.installCalls = [];
  emitter.quitHandlers = 0;
  /** Set to an Error to make the install fail like AppImageUpdater does (dispatchError). */
  emitter.installError = null;
  emitter.renameTo = null;
  emitter.setFeedURL = (cfg) => emitter.feedConfigs.push(cfg);
  emitter.checkForUpdates = () => {
    emitter.checkCount += 1;
    return Promise.resolve({});
  };
  emitter.addQuitHandler = () => {
    emitter.quitHandlers += 1;
  };
  emitter.quitAndInstall = (isSilent, isForceRunAfter) => {
    emitter.installCalls.push({ isSilent, isForceRunAfter });
    if (emitter.installError) {
      emitter.emit('error', emitter.installError);
      return;
    }
    if (emitter.renameTo) emitter.emit('appimage-filename-updated', emitter.renameTo);
  };
  return emitter;
}

function linuxUpdater({ env = { APPIMAGE: '/home/u/Aplicaciones/discord2.AppImage' }, checkAppImage = () => null, response = 0 } = {}) {
  const autoUpdater = makeFakeAutoUpdater();
  const dialogs = [];
  const logs = [];
  const relaunches = [];
  const updater = createUpdater({
    app: { isPackaged: true },
    platform: 'linux',
    env,
    dialog: { showMessageBox: async (opts) => (dialogs.push(opts), { response }) },
    getMainWindow: () => null,
    autoUpdater,
    log: (m) => logs.push(m),
    verifyInstaller: (args) => verifyInstallerFile({ ...args, publicKeys: PUBLIC }),
    checkAppImage,
    relaunch: (args) => relaunches.push(args),
  });
  return { autoUpdater, updater, dialogs, logs, relaunches };
}

// --- Updater logic ---------------------------------------------------------------------------

test('Linux AppImage: uses the configured server feed and downloads differentially', async () => {
  const { autoUpdater, updater } = linuxUpdater();
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
  assert.deepEqual(autoUpdater.feedConfigs, [{ provider: 'generic', url: `${SERVER}/download` }]);
  assert.equal(autoUpdater.checkCount, 1);
  assert.equal(autoUpdater.autoDownload, true);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  assert.equal(autoUpdater.disableDifferentialDownload, false);
  // A redirect never moves the feed on Linux either.
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: 'https://evil.example' });
  assert.equal(autoUpdater.feedConfigs.length, 1);
});

test('Linux outside an AppImage: never checks and explains why', async () => {
  const { autoUpdater, updater, dialogs } = linuxUpdater({ env: {} });
  updater.init();
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
  assert.equal(await updater.checkNow({ interactive: true }), false);
  assert.equal(autoUpdater.checkCount, 0);
  assert.deepEqual(autoUpdater.feedConfigs, []);
  assert.equal(autoUpdater.listenerCount('error'), 0);
  assert.match(dialogs[0].message, /AppImage/);
});

test('Linux: a signed AppImage is offered, installs silently and restarts the new file', async () => {
  const { autoUpdater, updater, dialogs, relaunches } = linuxUpdater();
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
  const { file, buf } = tempAppImage();
  autoUpdater.renameTo = '/home/u/Aplicaciones/Discord2-2.6.1.AppImage';
  autoUpdater.emit('update-available', { version: '2.6.1' });
  autoUpdater.emit('update-downloaded', { version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) });
  await flush();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Actualización lista');
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(autoUpdater.quitHandlers, 1, '«Más tarde» really installs on quit');
  assert.deepEqual(autoUpdater.installCalls, [{ isSilent: true, isForceRunAfter: false }]);
  assert.deepEqual(relaunches, [{ appImage: '/home/u/Aplicaciones/Discord2-2.6.1.AppImage' }]);
});

test('Linux: an unversioned AppImage is restarted at the same path', async () => {
  const { autoUpdater, updater, relaunches } = linuxUpdater();
  updater.init();
  const { file, buf } = tempAppImage();
  autoUpdater.emit('update-downloaded', { version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) });
  await flush();
  assert.deepEqual(relaunches, [{ appImage: '/home/u/Aplicaciones/discord2.AppImage' }]);
});

test('Linux: «Más tarde» does not restart anything', async () => {
  const { autoUpdater, updater, relaunches } = linuxUpdater({ response: 1 });
  updater.init();
  const { file, buf } = tempAppImage();
  autoUpdater.emit('update-downloaded', { version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) });
  await flush();
  assert.equal(autoUpdater.installCalls.length, 0);
  assert.equal(relaunches.length, 0);
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
});

for (const [name, makeInfo] of [
  ['signed with a foreign key', (file, buf) => ({ version: '2.6.1', downloadedFile: file, discord2Signature: signWith(foreignKeys.privateKey, '2.6.1', buf) })],
  ['without a signature', (file) => ({ version: '2.6.1', downloadedFile: file })],
  ['an old signed AppImage relabelled as newer', (file, buf) => ({ version: '9.9.9', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) })],
  ['with tampered bytes', (file) => ({ version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', Buffer.from('original')) })],
]) {
  test(`Linux: an AppImage ${name} is blocked: no prompt, no install, no restart`, async () => {
    const { autoUpdater, updater, dialogs, relaunches, logs } = linuxUpdater();
    updater.init();
    const { file, buf } = tempAppImage();
    autoUpdater.emit('update-downloaded', makeInfo(file, buf));
    await flush();
    assert.equal(autoUpdater.installCalls.length, 0);
    assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    assert.equal(autoUpdater.quitHandlers, 0);
    assert.equal(relaunches.length, 0);
    assert.equal(dialogs[0].title, 'Actualización bloqueada');
    assert.ok(logs.some((l) => l.includes('BLOCKED')));
  });
}

test('Linux: a read-only AppImage only checks, and says how to get the new version', async () => {
  const reason = 'la carpeta /opt/apps es de solo lectura para tu usuario';
  const { autoUpdater, updater, dialogs } = linuxUpdater({ checkAppImage: () => reason });
  updater.setServer({ configuredOrigin: SERVER, visitedOrigin: SERVER });
  assert.equal(autoUpdater.autoDownload, false, 'nothing is downloaded');
  autoUpdater.emit('update-available', { version: '2.6.1' });
  await flush();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Actualización disponible');
  assert.match(dialogs[0].message, /2\.6\.1/);
  assert.match(dialogs[0].message, /solo lectura/);
  assert.match(dialogs[0].detail, new RegExp(`${SERVER}/download/discord2.AppImage`));
  assert.equal(updater.getStatus(), null);
  // Shown once per version, not at every background check.
  autoUpdater.emit('update-available', { version: '2.6.1' });
  await flush();
  assert.equal(dialogs.length, 1);
  // A click on «Buscar actualizaciones…» still runs (it is not stuck «checking»).
  assert.equal(await updater.checkNow({ interactive: true }), true);
});

test('Linux: an AppImage that became read-only after downloading is not installed', async () => {
  let blocker = null;
  const { autoUpdater, updater, dialogs, relaunches } = linuxUpdater({ checkAppImage: () => blocker });
  updater.init();
  const { file, buf } = tempAppImage();
  blocker = 'no tienes permiso para modificar /x/discord2.AppImage';
  autoUpdater.emit('update-downloaded', { version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) });
  await flush();
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  assert.equal(autoUpdater.installCalls.length, 0);
  assert.equal(relaunches.length, 0);
  assert.equal(dialogs[0].title, 'Actualización disponible');
});

test('Linux: a failing install shows a clear message and does not restart', async () => {
  const { autoUpdater, updater, dialogs, relaunches } = linuxUpdater();
  updater.init();
  autoUpdater.installError = new Error('EACCES: permission denied, unlink');
  const { file, buf } = tempAppImage();
  autoUpdater.emit('update-downloaded', { version: '2.6.1', downloadedFile: file, discord2Signature: signWith(projectKeys.privateKey, '2.6.1', buf) });
  await flush();
  assert.equal(relaunches.length, 0);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  const failure = dialogs.find((d) => d.title === 'No se pudo instalar la actualización');
  assert.ok(failure);
  assert.match(failure.message, /EACCES/);
});

test('appImageInstallBlocker: writable, read-only folder, foreign file, no AppImage', () => {
  const { dir, file } = tempAppImage();
  assert.equal(appImageInstallBlocker(file), null);
  assert.match(appImageInstallBlocker(undefined), /no se está ejecutando como AppImage/);
  assert.match(appImageInstallBlocker('relativo.AppImage'), /no es absoluta/);
  const roDir = (p) => {
    if (p === dir) throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
  };
  assert.match(appImageInstallBlocker(file, { access: roDir }), /solo lectura/);
  const roFile = (p) => {
    if (p === file) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  };
  assert.match(appImageInstallBlocker(file, { access: roFile }), /permiso/);
});

// --- Restart outside the AppImage mount --------------------------------------------------------

test('relaunch command waits for the pid and starts the given image with the args', () => {
  const [cmd, argv] = appImageRelaunchCommand({ pid: 42, appImage: '/a/Discord2-2.6.1.AppImage', args: ['--ozone-platform=x11'], exists: () => false });
  assert.equal(cmd, '/bin/sh');
  assert.equal(appImageRelaunchCommand({ pid: 1, appImage: '/a', exists: () => true })[0], '/bin/bash');
  assert.equal(argv[0], '-c');
  assert.deepEqual(argv.slice(2), ['42', '/a/Discord2-2.6.1.AppImage', '--ozone-platform=x11']);
  assert.throws(() => appImageRelaunchCommand({ pid: 1, appImage: '' }));
});

test('relaunch helper really starts the image after the old process exits', { skip: process.platform === 'win32' }, async () => {
  const dir = tempDir();
  const out = path.join(dir, 'ran.txt');
  const img = path.join(dir, 'Discord2 2.6.1 con espacios.AppImage');
  fs.writeFileSync(img, `#!/bin/sh\necho "$@" > "${out}"\n`, { mode: 0o755 });
  const old = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)']);
  relaunchAppImage({ spawn, pid: old.pid, appImage: img, args: ['--a', 'b c'] });
  await flush();
  assert.equal(fs.existsSync(out), false, 'waits while the old process lives');
  await new Promise((r) => old.on('exit', r));
  for (let i = 0; i < 50 && !fs.existsSync(out); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.readFileSync(out, 'utf8').trim(), '--a b c');
});

for (const shell of ['/bin/sh', '/bin/bash'].filter((s) => fs.existsSync(s))) {
  test(`relaunch helper (${shell}) does not pass inherited descriptors (AppImage keepalive) to the new app`, { skip: process.platform !== 'linux' }, async () => {
    const dir = tempDir();
    const out = path.join(dir, 'fds.txt');
    const img = path.join(dir, 'img.AppImage');
    fs.writeFileSync(img, `#!/bin/sh\nls /proc/$$/fd > "${out}"\n`, { mode: 0o755 });
    // Stand-ins for the runtime's keepalive pipe (fd 3) and a high, non-CLOEXEC fd of Electron.
    const [cmd, argv] = appImageRelaunchCommand({ pid: 999999999, appImage: img, exists: (p) => p === '/bin/bash' && shell === '/bin/bash' });
    const keep = fs.openSync(path.join(dir, 'keepalive'), 'w');
    const child = spawn(cmd, argv, { stdio: ['ignore', 'ignore', 'ignore', keep, ...Array(40).fill('ignore'), keep] });
    await new Promise((r) => child.on('exit', r));
    fs.closeSync(keep);
    const fds = fs.readFileSync(out, 'utf8').split(/\s+/).filter(Boolean).map(Number);
    assert.ok(!fds.includes(3), `fd 3 leaked: ${fds}`);
    if (shell === '/bin/bash') assert.ok(!fds.includes(43), `fd 43 leaked: ${fds}`);
  });
}

// --- Feed: latest-linux.yml generation and signature -----------------------------------------

test('latest-linux.yml has the electron-updater format and refuses wrong names', async () => {
  assert.equal(appImageName('2.6.1'), 'Discord2-2.6.1.AppImage');
  assert.throws(() => appImageName('2.6'));
  assert.throws(() => appImageName('2.6.1; rm -rf /'));
  const { file, buf } = tempAppImage('2.6.1');
  const yml = await writeLinuxFeed(file, '2.6.1', { now: () => new Date('2026-12-09T10:00:00Z'), blockMap: false });
  const text = fs.readFileSync(yml, 'utf8');
  assert.equal(path.basename(yml), 'latest-linux.yml');
  assert.equal(
    text,
    linuxFeedYml({ version: '2.6.1', file: 'Discord2-2.6.1.AppImage', sha512: sha512b64(buf), size: buf.length, releaseDate: '2026-12-09T10:00:00.000Z' }),
  );
  assert.match(text, /^files:\n {2}- url: Discord2-2\.6\.1\.AppImage\n {4}sha512: .+\n {4}size: \d+$/m);
  const top = readTopLevel(text);
  assert.equal(top.version, '2.6.1');
  assert.equal(top.path, 'Discord2-2.6.1.AppImage');
  assert.equal(top.sha512, sha512b64(buf));
  await assert.rejects(writeLinuxFeed(file, '2.6.2'), /debería llamarse/);
});

test('signing latest-linux.yml: the app accepts it, and a swapped AppImage is caught', async () => {
  const { dir, file } = tempAppImage('2.6.1');
  const yml = await writeLinuxFeed(file, '2.6.1');
  assert.deepEqual(resolveFeeds(dir), [yml]);
  await signFeed(yml, { privateKey: projectKeys.privateKey, publicKeys: PUBLIC });
  const top = readTopLevel(fs.readFileSync(yml, 'utf8'));
  assert.equal((await checkFeed(yml, { publicKeys: PUBLIC })).ok, true);
  // What the app does with the downloaded file and the feed it read:
  assert.equal(await verifyInstallerFile({ filePath: file, version: top.version, signature: top.discord2Signature, publicKeys: PUBLIC }), null);
  // A foreign key never gets written.
  const before = fs.readFileSync(yml, 'utf8');
  await assert.rejects(signFeed(yml, { privateKey: foreignKeys.privateKey, publicKeys: PUBLIC }), /no verifica/);
  assert.equal(fs.readFileSync(yml, 'utf8'), before);
  // Replacing the AppImage after signing: the feed's sha512 no longer matches.
  fs.writeFileSync(file, 'otro contenido');
  await assert.rejects(checkFeed(yml, { publicKeys: PUBLIC }), /no coincide/);
});

test('a folder with both feeds signs and checks both (Windows + Linux)', async () => {
  const { dir, file } = tempAppImage('2.6.1');
  await writeLinuxFeed(file, '2.6.1');
  const exe = path.join(dir, 'Discord2 Setup 2.6.1.exe');
  fs.writeFileSync(exe, 'MZ');
  const sha = sha512b64(Buffer.from('MZ'));
  fs.writeFileSync(path.join(dir, 'latest.yml'), `version: 2.6.1\npath: Discord2 Setup 2.6.1.exe\nsha512: ${sha}\n`);
  const feeds = resolveFeeds(dir);
  assert.deepEqual(feeds.map((f) => path.basename(f)), ['latest.yml', 'latest-linux.yml']);
  for (const f of feeds) await signFeed(f, { privateKey: projectKeys.privateKey, publicKeys: PUBLIC });
  for (const f of feeds) assert.equal((await checkFeed(f, { publicKeys: PUBLIC })).ok, true);
  assert.throws(() => resolveFeeds(tempDir()), /no hay latest\.yml ni latest-linux\.yml/);
});

test('publicar-linux.sh: signs, copies AppImage, stable copy and feed last, deletes nothing', { skip: process.platform === 'win32' }, async () => {
  // Real script with a throwaway key: the CLI only trusts updateKeys.js, so check that it refuses
  // a foreign key *before* copying anything to the publish folder.
  const { dir, file } = tempAppImage('2.6.1');
  await writeLinuxFeed(file, '2.6.1');
  const releases = tempDir();
  fs.writeFileSync(path.join(releases, 'Discord2-2.6.0.AppImage'), 'vieja');
  fs.writeFileSync(path.join(releases, 'latest.yml'), 'version: 2.6.0\n');
  const keyFile = path.join(tempDir(), 'k.pem');
  fs.writeFileSync(keyFile, foreignKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const res = spawnSync('bash', [path.join(__dirname, '..', '..', 'scripts', 'publicar-linux.sh'), dir], {
    env: { ...process.env, DISCORD2_UPDATE_KEY: keyFile, RELEASES_DIR: releases },
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /no verifica/);
  assert.deepEqual(fs.readdirSync(releases).sort(), ['Discord2-2.6.0.AppImage', 'latest.yml']);
});

test('Linux: DISCORD2_UPDATE_FULL_DOWNLOAD=1 always downloads the whole AppImage', () => {
  const { autoUpdater, updater } = linuxUpdater({ env: { APPIMAGE: '/a/discord2.AppImage', DISCORD2_UPDATE_FULL_DOWNLOAD: '1' } });
  updater.init();
  assert.equal(autoUpdater.disableDifferentialDownload, true);
});

test('feed: embeds the blockmap once, lists blockMapSize and hashes the final file', async () => {
  const { embeddedBlockMapSize } = require('../../scripts/generar-latest-linux');
  const { dir, file } = tempAppImage('2.12.0', crypto.randomBytes(300 * 1024).toString('base64'));
  try {
    const before = fs.statSync(file).size;
    assert.equal(embeddedBlockMapSize(file), null);
    const yml = fs.readFileSync(await writeLinuxFeed(file, '2.12.0'), 'utf8');
    const size = embeddedBlockMapSize(file);
    assert.ok(size > 0);
    assert.match(yml, new RegExp(`^    blockMapSize: ${size}$`, 'm'));
    const after = fs.statSync(file).size;
    assert.equal(after, before + size + 4);
    assert.match(yml, new RegExp(`^    size: ${after}$`, 'm'));
    assert.match(yml, new RegExp(`^sha512: ${sha512b64(fs.readFileSync(file)).replace(/[+/]/g, '\\$&')}$`, 'm'));
    await writeLinuxFeed(file, '2.12.0');
    assert.equal(fs.statSync(file).size, after, 'running it again does not append a second blockmap');
    const plain = tempAppImage('2.12.0', 'x'.repeat(5000));
    const ymlPlain = fs.readFileSync(await writeLinuxFeed(plain.file, '2.12.0', { blockMap: false }), 'utf8');
    assert.doesNotMatch(ymlPlain, /blockMapSize/);
    fs.rmSync(plain.dir, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
