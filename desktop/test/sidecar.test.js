'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { SidecarManager, nextRestart, sidecarEnv } = require('../src/sidecar');

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.killed = false;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killSignal = null;
  }
  kill(signal) {
    this.killed = true;
    this.killSignal = signal;
    return true;
  }
}

function harness({ portInUse = false } = {}) {
  const children = [];
  const timers = [];
  const logs = [];
  let clock = 0;
  let gaveUp = 0;
  const mgr = new SidecarManager({
    binaryPath: '/bin/discord2-native-client',
    spawn: (bin, args, opts) => {
      const child = new FakeChild(100 + children.length);
      child.bin = bin;
      child.opts = opts;
      children.push(child);
      return child;
    },
    isPortInUse: async () => portInUse,
    log: (m) => logs.push(m),
    onGiveUp: () => gaveUp++,
    env: { PATH: '/usr/bin' },
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => {
      t.cleared = true;
    },
    now: () => clock,
  });
  return {
    mgr,
    children,
    timers,
    logs,
    advance: (ms) => (clock += ms),
    gaveUp: () => gaveUp,
  };
}

test('nextRestart backs off linearly and gives up after 5 quick crashes', () => {
  assert.deepEqual(nextRestart({ restarts: 0, uptimeMs: 100 }), { restarts: 1, delayMs: 1000 });
  assert.deepEqual(nextRestart({ restarts: 4, uptimeMs: 100 }), { restarts: 5, delayMs: 5000 });
  assert.equal(nextRestart({ restarts: 5, uptimeMs: 100 }), null);
  // A long, stable run resets the counter.
  assert.deepEqual(nextRestart({ restarts: 5, uptimeMs: 60_000 }), { restarts: 1, delayMs: 1000 });
});

test('sidecarEnv clears LD_LIBRARY_PATH only inside an AppImage', () => {
  assert.equal(sidecarEnv({ APPIMAGE: '/x.AppImage', LD_LIBRARY_PATH: '/tmp/.mount/usr/lib' }).LD_LIBRARY_PATH, undefined);
  assert.equal(sidecarEnv({ LD_LIBRARY_PATH: '/opt/lib' }).LD_LIBRARY_PATH, '/opt/lib');
});

test('sidecarEnv tells the engine which process tree to keep out of the shared system audio', () => {
  assert.equal(sidecarEnv({}, 4321).DISCORD2_HOST_PID, '4321');
  assert.equal(sidecarEnv({}).DISCORD2_HOST_PID, String(process.pid));
});

test('reuses an engine that already owns the IPC port', async () => {
  const h = harness({ portInUse: true });
  assert.equal(await h.mgr.start(), 'reused');
  assert.equal(h.children.length, 0);
});

test('restarts a crashed engine and stops cleanly on quit', async () => {
  const h = harness();
  assert.equal(await h.mgr.start(), 'spawned');
  assert.equal(h.children.length, 1);
  assert.equal(h.children[0].bin, '/bin/discord2-native-client');
  assert.deepEqual(h.children[0].opts.env, { PATH: '/usr/bin' });

  h.children[0].stderr.emit('data', 'line one\nline two\n');
  assert.ok(h.logs.includes('[discord2-native-client] line one'));

  h.advance(500);
  h.children[0].emit('exit', 1, null);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 1000);
  h.timers[0].fn();
  assert.equal(h.children.length, 2);

  h.mgr.stop();
  assert.equal(h.children[1].killSignal, 'SIGTERM');
  // Exit after quitting must not schedule another restart.
  h.children[1].emit('exit', null, 'SIGTERM');
  assert.equal(h.timers.length, 1);
});

test('gives up after repeated quick crashes', async () => {
  const h = harness();
  await h.mgr.start();
  for (let i = 0; i < 5; i++) {
    h.children[h.children.length - 1].emit('exit', 101, null);
    h.timers[h.timers.length - 1].fn();
  }
  assert.equal(h.children.length, 6);
  h.children[5].emit('exit', 101, null);
  assert.equal(h.gaveUp(), 1);
  assert.equal(h.timers.length, 5);
});

test('a missing binary is reported once and not retried', async () => {
  const h = harness();
  await h.mgr.start();
  h.children[0].emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
  h.children[0].emit('exit', -2, null);
  assert.equal(h.timers.length, 0);
  assert.ok(h.logs.some((l) => l.includes('ENOENT')));
});

test('stop cancels a pending restart', async () => {
  const h = harness();
  await h.mgr.start();
  h.children[0].emit('exit', 1, null);
  h.mgr.stop();
  assert.equal(h.timers[0].cleared, true);
});
