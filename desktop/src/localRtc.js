'use strict';

// Local RTC shortcut (docs/propuesta-publicar-local.md): tells the renderer whether the LiveKit RTC
// port is being served on this machine's loopback (the Docker-published port of the Discord 2 stack),
// so the frontend can add a `127.0.0.1:<port>` ICE candidate and skip the VPN round trip.
// Only answers yes/no for one port at a time and caches the result briefly.

const net = require('node:net');

const PROBE_TIMEOUT_MS = 300;
const CACHE_TTL_MS = 30_000;

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function isDisabled(env = process.env) {
  const v = String(env.DISCORD2_LOCAL_RTC ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

/** Resolves true when a TCP connection to 127.0.0.1:<port> succeeds. */
function probeLoopbackPort(port, { timeoutMs = PROBE_TIMEOUT_MS, connect = net.connect } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function createLocalRtcProber({ env = process.env, probe = probeLoopbackPort, now = Date.now } = {}) {
  const cache = new Map();
  return async function isLocalRtcPort(port) {
    if (isDisabled(env) || !isValidPort(port)) return false;
    const hit = cache.get(port);
    if (hit && now() - hit.at < CACHE_TTL_MS) return hit.result;
    const result = probe(port).catch(() => false);
    cache.set(port, { at: now(), result });
    return result;
  };
}

module.exports = { isValidPort, isDisabled, probeLoopbackPort, createLocalRtcProber, CACHE_TTL_MS };
