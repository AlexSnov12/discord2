'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const policy = require('../src/overlayPolicy');
const { OverlayManager, loadOverlaySettings } = require('../src/overlay');
const { IPC } = require('../src/config');

const SERVER = 'https://chat.example.com:18178';

// --- policy -------------------------------------------------------------------------------

test('overlay URL is /overlay of the trusted HTTPS server only', () => {
  assert.equal(policy.overlayUrlFor(SERVER), `${SERVER}/overlay`);
  assert.equal(policy.overlayUrlFor(null), null);
  assert.equal(policy.overlayUrlFor('http://chat.example.com'), null);
  assert.equal(policy.isOverlayUrl(`${SERVER}/overlay`, SERVER), true);
  assert.equal(policy.isOverlayUrl(`${SERVER}/overlay?v=2#x`, SERVER), true);
  assert.equal(policy.isOverlayUrl(`${SERVER}/`, SERVER), false);
  assert.equal(policy.isOverlayUrl(`${SERVER}/overlay/../admin`, SERVER), false);
  assert.equal(policy.isOverlayUrl('https://evil.example/overlay', SERVER), false);
  assert.equal(policy.isOverlayUrl(`${SERVER}/overlay`, null), false);
});

test('accelerators need a modifier (or a function key) and known keys', () => {
  assert.equal(policy.normalizeAccelerator('Alt+Shift+o'), 'Alt+Shift+O');
  assert.equal(policy.normalizeAccelerator('CommandOrControl+F9'), 'CommandOrControl+F9');
  assert.equal(policy.normalizeAccelerator('F10'), 'F10');
  assert.equal(policy.normalizeAccelerator(''), '');
  assert.equal(policy.normalizeAccelerator('O'), null);
  // Shift alone is not enough: it would take a capital letter (or Shift+Space) from every app.
  assert.equal(policy.normalizeAccelerator('Shift+A'), null);
  assert.equal(policy.normalizeAccelerator('Shift+Space'), null);
  assert.equal(policy.normalizeAccelerator('Shift+F5'), 'Shift+F5');
  assert.equal(policy.normalizeAccelerator('Ctrl+Shift+A'), 'Ctrl+Shift+A');
  assert.equal(policy.normalizeAccelerator('Alt+Alt+O'), null);
  assert.equal(policy.normalizeAccelerator('Hyper+O'), null);
  assert.equal(policy.normalizeAccelerator('Alt+'), null);
  assert.equal(policy.normalizeAccelerator(42), null);
});

test('settings parse with per-field defaults', () => {
  assert.deepEqual(policy.parseOverlaySettings(null), {
    enabled: false,
    displayId: null,
    hotkeys: { ...policy.DEFAULT_HOTKEYS },
  });
  assert.deepEqual(
    policy.parseOverlaySettings({ enabled: true, displayId: 7, hotkeys: { toggle: 'F8', interact: 'bad' } }),
    { enabled: true, displayId: 7, hotkeys: { toggle: 'F8', interact: policy.DEFAULT_HOTKEYS.interact } },
  );
  assert.equal(policy.parseOverlaySettings({ enabled: 'yes' }).enabled, false);
});

test('linux session detection and XWayland switch', () => {
  assert.equal(policy.detectLinuxSession({ XDG_SESSION_TYPE: 'wayland' }), 'wayland');
  assert.equal(policy.detectLinuxSession({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), 'wayland');
  assert.equal(policy.detectLinuxSession({ DISPLAY: ':0' }), 'x11');
  assert.equal(policy.detectLinuxSession({ XDG_CURRENT_DESKTOP: 'gamescope', DISPLAY: ':1' }), 'gamescope');
  assert.equal(policy.detectLinuxSession({ GAMESCOPE_WAYLAND_DISPLAY: 'gamescope-0' }), 'gamescope');
  assert.equal(policy.detectLinuxSession({ DISPLAY: ':0' }, 'win32'), null);

  assert.equal(policy.runningOzoneFor({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, argv: [] }), 'wayland');
  assert.equal(policy.runningOzoneFor({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, argv: ['--ozone-platform=x11'] }), 'x11');
  assert.equal(policy.runningOzoneFor({ platform: 'linux', env: { DISPLAY: ':0' }, argv: [] }), 'x11');
  assert.equal(policy.runningOzoneFor({ platform: 'win32', env: {}, argv: [] }), null);
  assert.deepEqual(policy.argsWithOzone(['.', '--no-sandbox'], true), ['.', '--no-sandbox', '--ozone-platform=x11']);
  assert.deepEqual(policy.argsWithOzone(['.', '--ozone-platform=x11'], true), ['.', '--ozone-platform=x11']);
  assert.deepEqual(policy.argsWithOzone(['.', '--ozone-platform=x11'], false), ['.']);

  const enabled = { enabled: true };
  assert.equal(policy.shouldForceX11({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, settings: enabled }), true);
  assert.equal(policy.shouldForceX11({ platform: 'linux', env: { DISPLAY: ':0' }, settings: enabled }), false);
  assert.equal(policy.shouldForceX11({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, settings: { enabled: false } }), false);
  assert.equal(policy.shouldForceX11({ platform: 'win32', env: {}, settings: enabled }), false);
  assert.equal(
    policy.shouldForceX11({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1', DISCORD2_OVERLAY_NO_X11: '1' }, settings: enabled }),
    false,
  );
});

test('only gamescope needs an extra X11 atom; xid comes from the media source id', () => {
  assert.equal(policy.isKdeSession({ XDG_CURRENT_DESKTOP: 'KDE' }), true);
  assert.equal(policy.isKdeSession({ XDG_CURRENT_DESKTOP: 'GNOME' }), false);
  assert.deepEqual(policy.x11OverlayProps({ gamescope: false }), []);
  assert.deepEqual(policy.x11OverlayProps({ gamescope: true })[0].slice(-2), ['GAMESCOPE_EXTERNAL_OVERLAY', '1']);
  assert.equal(policy.xidFromMediaSourceId('window:29360131:1'), 29360131);
  assert.equal(policy.xidFromMediaSourceId('screen:0:0'), null);
  assert.equal(policy.xidFromMediaSourceId(undefined), null);
});

test('capabilities per platform', () => {
  assert.equal(policy.overlayCapabilities({ platform: 'win32', env: {} }).overFullscreen, 'borderless');
  const wl = policy.overlayCapabilities({ platform: 'linux', env: { XDG_SESSION_TYPE: 'wayland' }, ozone: 'wayland' });
  assert.equal(wl.supported, false);
  assert.equal(wl.needsRestart, true);
  const kde = policy.overlayCapabilities({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
    ozone: 'x11',
    xprop: true,
  });
  assert.equal(kde.supported, true);
  assert.equal(kde.overFullscreen, 'yes');
  const noXprop = policy.overlayCapabilities({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'KDE', DISPLAY: ':0' }, ozone: 'x11', xprop: false });
  assert.deepEqual(noXprop.notes, [], 'KDE needs no xprop');
  assert.equal(noXprop.overFullscreen, 'yes');
  const gsNoXprop = policy.overlayCapabilities({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'gamescope' }, ozone: 'x11', xprop: false });
  assert.deepEqual(gsNoXprop.notes, ['gamescope-experimental', 'xprop-missing']);
  assert.equal(gsNoXprop.overFullscreen, 'no');
  assert.equal(policy.overlayCapabilities({ platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'gamescope' }, ozone: 'x11', xprop: true }).notes.includes('gamescope-experimental'), true);
});

test('relayed messages must be small plain objects with a type', () => {
  assert.deepEqual(policy.sanitizeRelayMessage({ type: 'voice', a: [1] }), { type: 'voice', a: [1] });
  assert.equal(policy.sanitizeRelayMessage(null), null);
  assert.equal(policy.sanitizeRelayMessage([]), null);
  assert.equal(policy.sanitizeRelayMessage({ type: '' }), null);
  assert.equal(policy.sanitizeRelayMessage({ data: 1 }), null);
  assert.equal(policy.sanitizeRelayMessage({ type: 'x', big: 'a'.repeat(policy.MAX_RELAY_BYTES) }), null);
  const cyclic = { type: 'x' };
  cyclic.self = cyclic;
  assert.equal(policy.sanitizeRelayMessage(cyclic), null);
  // Functions and other non-JSON values are dropped by the copy.
  assert.deepEqual(policy.sanitizeRelayMessage({ type: 'x', fn: () => 1 }), { type: 'x' });
});

test('preload channel names and API version stay in sync with config', () => {
  for (const file of ['preload.js', 'overlayPreload.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
    for (const [key, value] of src.matchAll(/^\s+(overlay\w+): '([^']+)'/gm).map((m) => [m[1], m[2]])) {
      assert.equal(IPC[key], value, `${file}: ${key}`);
    }
    assert.match(src, new RegExp(`OVERLAY_API_VERSION = ${policy.OVERLAY_API_VERSION};`));
  }
});

test('loadOverlaySettings tolerates missing or broken files', () => {
  assert.equal(loadOverlaySettings('/nope', () => { throw new Error('ENOENT'); }).enabled, false);
  assert.equal(loadOverlaySettings('/x', () => '{bad').enabled, false);
  assert.equal(loadOverlaySettings('/x', () => '{"enabled":true}').enabled, true);
});

// --- manager ------------------------------------------------------------------------------

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.url = '';
    this.sent = [];
    this.mainFrame = { url: '' };
  }
  getURL() {
    return this.url;
  }
  send(channel, payload) {
    this.sent.push([channel, payload]);
  }
  setWindowOpenHandler(fn) {
    this.openHandler = fn;
  }
}

function makeFakes() {
  const windows = [];
  class FakeWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.webContents = new FakeWebContents();
      this.visible = false;
      this.destroyed = false;
      this.ignore = null;
      windows.push(this);
    }
    setAlwaysOnTop(v, level) {
      this.onTop = [v, level];
    }
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents(v, o) {
      this.ignore = [v, o];
    }
    setFocusable(v) {
      this.focusable = v;
    }
    focus() {
      this.focused = true;
    }
    setBounds(b) {
      this.bounds = b;
    }
    loadURL(url) {
      this.webContents.url = url;
      this.webContents.mainFrame.url = url;
      this.webContents.emit('did-finish-load');
      return Promise.resolve();
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    getMediaSourceId() {
      return 'window:42:0';
    }
  }
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 } },
  ];
  const screen = { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] };
  const shortcuts = new Map();
  const globalShortcut = {
    register(accel, fn) {
      if (accel === 'Alt+Shift+X') return false;
      shortcuts.set(accel, fn);
      return true;
    },
    unregister(accel) {
      shortcuts.delete(accel);
    },
  };
  return { FakeWindow, windows, screen, shortcuts, globalShortcut };
}

function makeManager(extra = {}) {
  const f = makeFakes();
  const toMain = [];
  const saved = [];
  const xprop = [];
  let origin = SERVER;
  const mgr = new OverlayManager({
    BrowserWindow: f.FakeWindow,
    screen: f.screen,
    globalShortcut: f.globalShortcut,
    preloadPath: '/p/overlayPreload.js',
    settings: { enabled: false },
    saveSettings: (s) => saved.push(s),
    getServerOrigin: () => origin,
    sendToMain: (c, p) => toMain.push([c, p]),
    platform: 'win32',
    env: {},
    ozone: null,
    execFile: async (file, args) => xprop.push([file, ...args]),
    channels: IPC,
    ...extra,
  });
  return { mgr, f, toMain, saved, xprop, setOrigin: (o) => (origin = o) };
}

const flush = () => new Promise((r) => setImmediate(r));

test('enabling creates a transparent click-through always-on-top window on /overlay', async () => {
  const { mgr, f, saved } = makeManager();
  const state = mgr.setEnabled(true);
  await flush();
  assert.equal(state.enabled, true);
  assert.equal(saved.at(-1).enabled, true);
  const win = f.windows[0];
  assert.ok(win);
  assert.equal(win.opts.transparent, true);
  assert.equal(win.opts.focusable, false);
  assert.equal(win.opts.webPreferences.contextIsolation, true);
  assert.equal(win.opts.webPreferences.nodeIntegration, false);
  assert.equal(win.opts.webPreferences.sandbox, true);
  assert.deepEqual(win.onTop, [true, 'screen-saver']);
  assert.deepEqual(win.ignore, [true, { forward: true }]);
  assert.equal(win.webContents.url, `${SERVER}/overlay`);
  assert.deepEqual(win.bounds, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(win.visible, true);
  assert.equal(f.shortcuts.size, 2);

  mgr.setEnabled(false);
  assert.equal(win.destroyed, true);
  assert.equal(f.shortcuts.size, 0);
});

test('no window without a trusted server, and it follows server changes', async () => {
  const { mgr, f, setOrigin } = makeManager();
  setOrigin(null);
  mgr.setEnabled(true);
  assert.equal(f.windows.length, 0);
  setOrigin(SERVER);
  mgr.sync();
  await flush();
  assert.equal(f.windows.length, 1);
  setOrigin(null);
  mgr.sync();
  assert.equal(f.windows[0].destroyed, true);
});

test('interactive and visibility toggles, display choice and hotkeys', async () => {
  const { mgr, f } = makeManager();
  mgr.setEnabled(true);
  await flush();
  const win = f.windows[0];
  mgr.setInteractive(true);
  assert.deepEqual(win.ignore, [false, undefined]);
  assert.equal(win.focusable, true, 'edit mode takes the keyboard');
  assert.equal(win.focused, true);
  mgr.setVisible(false);
  assert.equal(win.visible, false);
  assert.equal(mgr.interactive, false, 'hiding leaves edit mode');
  assert.equal(win.focusable, false, 'click-through mode never takes focus');
  f.shortcuts.get('Alt+Shift+O')();
  assert.equal(win.visible, true);
  assert.ok(win.webContents.sent.some(([c, p]) => c === IPC.overlayHotkey && p === 'toggle'));
  f.shortcuts.get('Alt+Shift+I')();
  assert.equal(mgr.interactive, true);

  mgr.setDisplay(2);
  assert.deepEqual(win.bounds, { x: 1920, y: 0, width: 2560, height: 1440 });
  mgr.setDisplay(99);
  assert.equal(mgr.settings.displayId, 99);
  mgr.placeWindow();
  assert.equal(win.bounds.width, 1920, 'unknown display falls back to the primary');

  const st = mgr.setHotkeys({ toggle: 'F8', interact: 'Alt+Shift+X' });
  assert.equal(st.hotkeys.toggle, 'F8');
  assert.deepEqual(st.hotkeyErrors, ['interact']);
  assert.equal(f.shortcuts.has('Alt+Shift+O'), false);
  mgr.setHotkeys({ toggle: 'nonsense' });
  assert.equal(mgr.settings.hotkeys.toggle, 'F8', 'invalid accelerators are ignored');
});

test('API v2: an idle overlay hides its window instead of staying transparent on top', async () => {
  const { mgr, f } = makeManager();
  mgr.setEnabled(true);
  await flush();
  const win = f.windows[0];
  assert.equal(win.opts.webPreferences.backgroundThrottling, true, 'timers throttled while hidden');
  assert.equal(win.visible, true, 'a page that never reports content behaves like API v1');

  let shows = 0;
  const realShow = win.showInactive.bind(win);
  win.showInactive = () => {
    shows += 1;
    realShow();
  };
  win.isVisible = () => win.visible;

  mgr.setContentVisible(false);
  assert.equal(win.visible, false, 'no widget draws anything: hidden');
  mgr.setContentVisible(true);
  assert.equal(win.visible, true);
  mgr.setContentVisible(true);
  assert.equal(shows, 1, 'repeated reports do not touch the window');

  mgr.setContentVisible(false);
  mgr.setInteractive(true);
  assert.equal(win.visible, true, 'edit mode shows the window to place widgets');
  mgr.setInteractive(false);
  assert.equal(win.visible, false, 'leaving edit mode with nothing to show hides it again');

  mgr.setContentVisible(true);
  mgr.setVisible(false);
  assert.equal(win.visible, false, 'the user toggle still wins');
  mgr.setVisible(true);
  assert.equal(win.visible, true);

  // A reload resets to "unknown" (shown) until the page reports again.
  mgr.setContentVisible(false);
  win.webContents.emit('did-finish-load');
  assert.equal(mgr.contentVisible, null);
});

test('relay only carries sanitized messages, and only to the loaded overlay', async () => {
  const { mgr, f, toMain } = makeManager();
  assert.equal(mgr.relayToOverlay({ type: 'voice' }), false, 'no window yet');
  mgr.setEnabled(true);
  await flush();
  const win = f.windows[0];
  assert.equal(mgr.relayToOverlay({ type: 'voice', n: 1 }), true);
  assert.deepEqual(win.webContents.sent.at(-1), [IPC.overlayMessage, { type: 'voice', n: 1 }]);
  assert.equal(mgr.relayToOverlay({ nope: 1 }), false);
  assert.equal(mgr.relayToMain({ type: 'overlay:hello' }), true);
  assert.deepEqual(toMain.at(-1), [IPC.overlayMessage, { type: 'overlay:hello' }]);
  // Navigated away from /overlay: nothing is sent.
  win.webContents.url = `${SERVER}/`;
  assert.equal(mgr.relayToOverlay({ type: 'voice' }), false);
});

test('only the overlay top frame on the trusted server is an overlay sender', async () => {
  const { mgr, f } = makeManager();
  mgr.setEnabled(true);
  await flush();
  const wc = f.windows[0].webContents;
  assert.equal(mgr.isOverlaySender({ sender: wc, senderFrame: wc.mainFrame }), true);
  assert.equal(mgr.isOverlaySender({ sender: wc, senderFrame: { url: `${SERVER}/overlay` } }), false);
  assert.equal(mgr.isOverlaySender({ sender: new FakeWebContents(), senderFrame: wc.mainFrame }), false);
  assert.equal(mgr.isOverlayWebContents(wc), true);
  // will-navigate away is blocked.
  let prevented = false;
  wc.emit('will-navigate', { preventDefault: () => (prevented = true) }, 'https://evil.example/');
  assert.equal(prevented, true);
  assert.deepEqual(wc.openHandler(), { action: 'deny' });
});

test('linux under native Wayland: no window, restart requested', () => {
  const { mgr, f } = makeManager({ platform: 'linux', env: { XDG_SESSION_TYPE: 'wayland' }, ozone: 'wayland' });
  const st = mgr.setEnabled(true);
  assert.equal(f.windows.length, 0);
  assert.equal(st.needsRestart, true);
  assert.equal(st.capabilities.notes[0], 'wayland-needs-xwayland');
});

test('linux KDE under XWayland: no xprop needed, restart to go back to Wayland', async () => {
  const { mgr, f, xprop } = makeManager({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
    ozone: 'x11',
    forcedX11: true,
    xprop: true,
  });
  const st = mgr.setEnabled(true);
  assert.equal(st.needsRestart, false);
  assert.equal(st.capabilities.overFullscreen, 'yes');
  await flush();
  assert.equal(xprop.length, 0);
  assert.equal(f.windows[0].webContents.url, `${SERVER}/overlay`);
  assert.equal(mgr.setEnabled(false).needsRestart, true);
});

test('gamescope: the external-overlay atom is set by xid before loading', async () => {
  const { mgr, f, xprop } = makeManager({
    platform: 'linux',
    env: { XDG_CURRENT_DESKTOP: 'gamescope', DISPLAY: ':1' },
    ozone: 'x11',
    forcedX11: true,
    xprop: true,
  });
  mgr.setEnabled(true);
  await flush();
  assert.deepEqual(xprop[0].slice(0, 3), ['xprop', '-id', '42']);
  assert.deepEqual(xprop[0].slice(-2), ['GAMESCOPE_EXTERNAL_OVERLAY', '1']);
  assert.equal(f.windows[0].webContents.url, `${SERVER}/overlay`);
});
