'use strict';

// Local RTC shortcut (docs/historico/propuesta-publicar-local.md): tells the renderer whether the LiveKit RTC
// port is being served on this machine (the Docker-published port of the Discord 2 stack), so the
// frontend can add local ICE candidates and skip the VPN round trip.
// Only answers for one port at a time and caches the result briefly.
//
// Local candidates are `127.0.0.1` plus this PC's own IPv4 address on the route to the server: on
// Windows (strong host model) WebRTC's sockets, bound to the LAN address, cannot send to 127.0.0.1,
// but they can send to their own address, where the Windows stack also publishes the RTC port
// (docker-compose.windows.yml).

const net = require('node:net');
const dgram = require('node:dgram');

const PROBE_TIMEOUT_MS = 300;
const CACHE_TTL_MS = 30_000;
// TEST-NET-1: only used for a route lookup (no packet is sent) when the server address is unknown.
const ROUTE_FALLBACK_IP = '192.0.2.1';

function isValidPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

function isDisabled(env = process.env) {
  const v = String(env.DISCORD2_LOCAL_RTC ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

/** A routable unicast IPv4 literal (not loopback, link-local, multicast or unspecified). */
function isUsableIpv4(ip) {
  if (typeof ip !== 'string' || net.isIPv4(ip) !== true) return false;
  const [a, b] = ip.split('.').map(Number);
  if (a === 0 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  return true;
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

/**
 * This PC's source IPv4 address for packets to `dest` (connecting a UDP socket only does a route
 * lookup), or null.
 */
function routeSourceIp(dest, { timeoutMs = PROBE_TIMEOUT_MS, createSocket = dgram.createSocket } = {}) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = createSocket('udp4');
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (ip) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(isUsableIpv4(ip) ? ip : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.once('error', () => finish(null));
    try {
      socket.connect(9, dest, (err) => {
        if (err) return finish(null);
        try {
          finish(socket.address().address);
        } catch {
          finish(null);
        }
      });
    } catch {
      finish(null);
    }
  });
}

/** Hosts for the local candidates: `127.0.0.1` and, if found, the route source IP to `serverIp`. */
async function localHosts(serverIp, { route = routeSourceIp } = {}) {
  const dest = isUsableIpv4(serverIp) ? serverIp : ROUTE_FALLBACK_IP;
  const hosts = ['127.0.0.1'];
  const ip = await route(dest).catch(() => null);
  if (isUsableIpv4(ip) && !hosts.includes(ip)) hosts.push(ip);
  return hosts;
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

/**
 * Returns `(port, serverIp) => Promise<string[] | null>`: the hosts for the local candidates when
 * the port is served on this PC, otherwise null.
 */
function createLocalRtcHostsResolver({ isLocalRtcPort = createLocalRtcProber(), hosts = localHosts } = {}) {
  return async function localRtcHosts(port, serverIp) {
    if (!(await isLocalRtcPort(port))) return null;
    return hosts(serverIp).catch(() => ['127.0.0.1']);
  };
}

module.exports = {
  isValidPort,
  isDisabled,
  isUsableIpv4,
  probeLoopbackPort,
  routeSourceIp,
  localHosts,
  createLocalRtcProber,
  createLocalRtcHostsResolver,
  CACHE_TTL_MS,
};
