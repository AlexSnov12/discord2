'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDesktopIntegration, desktopBaseName, desktopEntry, execArg, startedHidden } = require('../src/desktopIntegration');

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'd2-integ-'));
  const iconPath = path.join(home, 'icon.png');
  fs.writeFileSync(iconPath, 'PNG');
  return { home, iconPath, done: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const fakeApp = (extra = {}) => ({ getName: () => 'discord2-desktop', ...extra });

test('desktop name follows CHROME_DESKTOP (Wayland app_id / WM_CLASS)', () => {
  assert.equal(desktopBaseName({ env: { CHROME_DESKTOP: 'discord2-desktop.desktop' }, appName: 'x' }), 'discord2-desktop');
  assert.equal(desktopBaseName({ env: {}, appName: 'discord2-desktop' }), 'discord2-desktop');
  assert.equal(desktopBaseName({ env: { CHROME_DESKTOP: '../evil' }, appName: 'discord2-desktop' }), 'discord2-desktop');
});

test('Exec arguments are quoted per the Desktop Entry spec', () => {
  assert.equal(execArg('/home/a/Apps/Discord2-2.12.0.AppImage'), '/home/a/Apps/Discord2-2.12.0.AppImage');
  assert.equal(execArg('/home/a/Mis apps/D$2 "x"%.AppImage'), '"/home/a/Mis apps/D\\$2 \\"x\\"%%.AppImage"');
  const entry = desktopEntry({ appImage: '/a/b.AppImage', name: 'discord2-desktop', autostart: true });
  assert.match(entry, /^Exec=\/a\/b\.AppImage --hidden$/m);
  assert.match(entry, /^StartupWMClass=discord2-desktop$/m);
  assert.match(entry, /^X-Discord2-Managed=true$/m);
});

test('Linux AppImage: writes menu entry and icon, rewrites Exec after a rename, autostart on/off', () => {
  const s = sandbox();
  try {
    const env = { APPIMAGE: '/opt/Discord2-2.12.0.AppImage', CHROME_DESKTOP: 'discord2-desktop.desktop' };
    const integ = createDesktopIntegration({ app: fakeApp(), fs, env, platform: 'linux', home: s.home, iconPath: s.iconPath });
    const r = integ.syncLinux();
    assert.equal(r.done, true);
    assert.match(fs.readFileSync(integ.paths.menu, 'utf8'), /^Exec=\/opt\/Discord2-2\.12\.0\.AppImage %U$/m);
    assert.equal(fs.readFileSync(integ.paths.icon, 'utf8'), 'PNG');
    assert.deepEqual(integ.syncLinux().written, [], 'nothing rewritten when unchanged');

    assert.equal(integ.autostartSupported(), true);
    assert.equal(integ.getAutostart(), false);
    assert.equal(integ.setAutostart(true), true);
    assert.match(fs.readFileSync(integ.paths.autostart, 'utf8'), /--hidden/);

    const renamed = createDesktopIntegration({
      app: fakeApp(), fs, env: { ...env, APPIMAGE: '/opt/Discord2-2.13.0.AppImage' }, platform: 'linux', home: s.home, iconPath: s.iconPath,
    });
    renamed.syncLinux();
    assert.match(fs.readFileSync(renamed.paths.menu, 'utf8'), /2\.13\.0/);
    assert.match(fs.readFileSync(renamed.paths.autostart, 'utf8'), /2\.13\.0\.AppImage --hidden/);
    assert.equal(renamed.setAutostart(false), false);
    assert.equal(fs.existsSync(renamed.paths.autostart), false);
  } finally {
    s.done();
  }
});

test('a .desktop written by the user is never touched (nor their icon)', () => {
  const s = sandbox();
  try {
    const env = { APPIMAGE: '/opt/D.AppImage', XDG_DATA_HOME: path.join(s.home, 'data') };
    const integ = createDesktopIntegration({ app: fakeApp(), fs, env, platform: 'linux', home: s.home, iconPath: s.iconPath });
    fs.mkdirSync(path.dirname(integ.paths.menu), { recursive: true });
    fs.writeFileSync(integ.paths.menu, '[Desktop Entry]\nName=Mío\n');
    fs.mkdirSync(path.dirname(integ.paths.icon), { recursive: true });
    fs.writeFileSync(integ.paths.icon, 'MINE');
    const logs = [];
    createDesktopIntegration({ app: fakeApp(), fs, env, platform: 'linux', home: s.home, iconPath: s.iconPath, log: (m) => logs.push(m) }).syncLinux();
    assert.equal(fs.readFileSync(integ.paths.menu, 'utf8'), '[Desktop Entry]\nName=Mío\n');
    assert.equal(fs.readFileSync(integ.paths.icon, 'utf8'), 'MINE');
    assert.equal(logs.length, 1);
  } finally {
    s.done();
  }
});

test('not an AppImage (development, distro package) or turned off: nothing is written', () => {
  const s = sandbox();
  try {
    const dev = createDesktopIntegration({ app: fakeApp(), fs, env: {}, platform: 'linux', home: s.home, iconPath: s.iconPath });
    assert.equal(dev.syncLinux().done, false);
    assert.equal(dev.autostartSupported(), false);
    assert.equal(dev.setAutostart(true), false);
    const off = createDesktopIntegration({
      app: fakeApp(), fs, env: { APPIMAGE: '/opt/D.AppImage', DISCORD2_NO_DESKTOP_INTEGRATION: '1' }, platform: 'linux', home: s.home, iconPath: s.iconPath,
    });
    assert.equal(off.syncLinux().done, false);
    assert.deepEqual(fs.readdirSync(s.home), ['icon.png']);
  } finally {
    s.done();
  }
});

test('Windows: login item with --hidden', () => {
  let settings = { openAtLogin: false };
  const calls = [];
  const app = fakeApp({
    getLoginItemSettings: (opts) => (calls.push(['get', opts]), settings),
    setLoginItemSettings: (opts) => {
      calls.push(['set', opts]);
      settings = { openAtLogin: opts.openAtLogin };
    },
  });
  const integ = createDesktopIntegration({ app, fs, env: {}, platform: 'win32', home: 'C:\\Users\\a', iconPath: 'x' });
  assert.equal(integ.autostartSupported(), true);
  assert.equal(integ.setAutostart(true), true);
  assert.deepEqual(calls[0], ['set', { openAtLogin: true, args: ['--hidden'] }]);
  assert.equal(integ.syncLinux().done, false);
});

test('--hidden in argv', () => {
  assert.equal(startedHidden(['/opt/app', '--hidden']), true);
  assert.equal(startedHidden(['/opt/app']), false);
});
