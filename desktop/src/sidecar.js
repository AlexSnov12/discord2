'use strict';

const net = require('node:net');
const {
  NATIVE_IPC_HOST,
  NATIVE_IPC_PORT,
  SIDECAR_NAME,
  MAX_SIDECAR_RESTARTS,
  SIDECAR_STABLE_AFTER_MS,
} = require('./config');

/**
 * Restart policy after the engine exits unexpectedly. A run that lasted at least
 * `SIDECAR_STABLE_AFTER_MS` resets the counter; after `MAX_SIDECAR_RESTARTS` quick crashes
 * we give up. The delay grows linearly (1 s, 2 s, …).
 * @returns {{ restarts: number, delayMs: number } | null} `null` = give up.
 */
function nextRestart({ restarts, uptimeMs }) {
  const base = uptimeMs >= SIDECAR_STABLE_AFTER_MS ? 0 : restarts;
  const next = base + 1;
  if (next > MAX_SIDECAR_RESTARTS) return null;
  return { restarts: next, delayMs: next * 1000 };
}

/** Resolves `true` when something already listens on the native IPC port. */
function isNativePortInUse({ host = NATIVE_IPC_HOST, port = NATIVE_IPC_PORT, timeoutMs = 300 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (inUse) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(inUse);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * Environment for the engine. Inside an AppImage, an inherited `LD_LIBRARY_PATH` can force host
 * PipeWire plugins to load bundled libdbus/libsystemd and SIGSEGV on Fedora/Arch hosts.
 * `DISCORD2_HOST_PID` is this Electron process: on Windows the engine excludes its whole process
 * tree (renderers with the playlist and app sounds, and the engine itself) from the shared
 * system audio, so the call never echoes into the stream.
 */
function sidecarEnv(env = process.env, hostPid = process.pid) {
  const out = { ...env };
  if (out.APPIMAGE) delete out.LD_LIBRARY_PATH;
  out.DISCORD2_HOST_PID = String(hostPid);
  return out;
}

/**
 * Spawns `discord2-native-client`, restarts it when it crashes and kills it on quit.
 * All side effects are injectable for tests.
 */
class SidecarManager {
  constructor({
    binaryPath,
    spawn = require('node:child_process').spawn,
    isPortInUse = isNativePortInUse,
    log = (msg) => console.error(msg),
    onGiveUp = () => undefined,
    env = sidecarEnv(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = Date.now,
  }) {
    this.binaryPath = binaryPath;
    this.spawn = spawn;
    this.isPortInUse = isPortInUse;
    this.log = log;
    this.onGiveUp = onGiveUp;
    this.env = env;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.child = null;
    this.quitting = false;
    this.restarts = 0;
    this.restartTimer = null;
  }

  /** @returns {Promise<'spawned' | 'reused' | 'failed'>} */
  async start() {
    // An engine started by hand (or by a previous instance) already owns the port: reuse it.
    if (await this.isPortInUse()) {
      this.log(`[desktop] ${NATIVE_IPC_HOST}:${NATIVE_IPC_PORT} already in use; reusing the running native client`);
      return 'reused';
    }
    return this.spawnOnce() ? 'spawned' : 'failed';
  }

  spawnOnce() {
    if (this.quitting) return false;
    let child;
    try {
      child = this.spawn(this.binaryPath, [], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.log(`[desktop] failed to spawn ${SIDECAR_NAME}: ${err && err.message ? err.message : err}`);
      return false;
    }
    this.child = child;
    const startedAt = this.now();
    let spawnFailed = false;

    const pipe = (stream) => {
      if (!stream) return;
      stream.setEncoding?.('utf8');
      stream.on('data', (chunk) => {
        for (const line of String(chunk).split('\n')) {
          if (line.trim()) this.log(`[${SIDECAR_NAME}] ${line.trimEnd()}`);
        }
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    if (child.pid) this.log(`[desktop] ${SIDECAR_NAME} started (pid ${child.pid})`);

    child.once('error', (err) => {
      // ENOENT / EACCES: the binary is missing or not executable; retrying will not help.
      spawnFailed = true;
      this.log(`[desktop] failed to spawn ${SIDECAR_NAME}: ${err && err.message ? err.message : err}`);
      if (this.child === child) this.child = null;
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (spawnFailed) return;
      this.log(`[desktop] ${SIDECAR_NAME} exited (code ${code}, signal ${signal})`);
      this.handleExit(this.now() - startedAt);
    });
    return true;
  }

  handleExit(uptimeMs) {
    if (this.quitting) return;
    const next = nextRestart({ restarts: this.restarts, uptimeMs });
    if (!next) {
      this.log(`[desktop] ${SIDECAR_NAME} keeps crashing; giving up after ${MAX_SIDECAR_RESTARTS} restarts`);
      this.onGiveUp();
      return;
    }
    this.restarts = next.restarts;
    this.restartTimer = this.setTimer(() => {
      this.restartTimer = null;
      this.spawnOnce();
    }, next.delayMs);
  }

  stop() {
    this.quitting = true;
    if (this.restartTimer) {
      this.clearTimer(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch (err) {
        this.log(`[desktop] failed to kill ${SIDECAR_NAME}: ${err && err.message ? err.message : err}`);
      }
    }
  }
}

module.exports = { SidecarManager, nextRestart, isNativePortInUse, sidecarEnv };
