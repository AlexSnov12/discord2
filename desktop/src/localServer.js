'use strict';

// Local server shortcut for HTTP/WebSocket traffic.
//
// When the Discord 2 stack runs on this very PC, its domain (e.g. disc2.duckdns.org) resolves to
// the public IP of the VPN that hides the server. Every request of the local app then goes out
// through the home connection, into the VPN and back down its tunnel: the page, the chat, the
// LiveKit signalling and, above all, heavy media (playlist audio proxy, Jellyfin HLS, files) eat
// the tunnel's upload, which is what limits how many people can watch a screen share. Measured on
// 2026-12-11: 20 MB through the domain took 58 s and sent ~38 MB through tun0; through 127.0.0.1,
// 0.07 s and nothing through the tunnel.
//
// Docker publishes Caddy's HTTPS port on the host, so the same site answers on 127.0.0.1. We
// check that 127.0.0.1:<port> presents a *valid certificate for the server's
// domain* (so it really is that server, not something else listening on the port) and, only then,
// map the domain to 127.0.0.1 with `--host-resolver-rules`. On any other PC nothing listens there
// (or the certificate does not match) and nothing changes. DISCORD2_LOCAL_SERVER=0 turns it off.
//
// Chromium reads `--host-resolver-rules` before `app.ready`, but checking the certificate takes a
// round trip, and doing it synchronously on every launch (it used to spawn a second Electron as
// Node) slowed down every PC although only the one hosting the server benefits. So the decision
// is cached in `<userData>/local-server.json`: at launch we only read it, and after `ready` an
// in-process async probe refreshes it for the next launch. If the shortcut is on but the probe
// finds nothing listening (the server moved to another machine), the app restarts once without it.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');

const PROBE_TIMEOUT_MS = 1500;

function isDisabled(env = process.env) {
  const v = String(env.DISCORD2_LOCAL_SERVER ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

/**
 * `{ host, port }` of an https server URL whose host is a domain name worth mapping, or null
 * (IP literals and localhost already go where they should).
 */
function mappableServer(serverUrl) {
  let url;
  try {
    url = new URL(String(serverUrl || ''));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (!host || net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) return null;
  if (host === 'localhost' || host.endsWith('.localhost')) return null;
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  const port = url.port ? Number(url.port) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

const CACHE_FILE = 'local-server.json';

/** Host saved by the last probe as «served on this PC», or null. */
function loadLocalServerCache(userDataDir, readFile = fs.readFileSync) {
  try {
    const data = JSON.parse(readFile(path.join(userDataDir, CACHE_FILE), 'utf8'));
    const host = data && typeof data.host === 'string' ? data.host.toLowerCase() : null;
    return host && /^[a-z0-9.-]+$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

function saveLocalServerCache(userDataDir, host, writeFile = fs.writeFileSync) {
  try {
    writeFile(path.join(userDataDir, CACHE_FILE), `${JSON.stringify({ host: host || null })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Launch-time decision, without any I/O beyond the cache: the host to map to 127.0.0.1 when the
 * last probe found `serverUrl`'s domain served on this PC, otherwise null.
 */
function cachedLocalServer(serverUrl, cachedHost, { env = process.env } = {}) {
  if (isDisabled(env)) return null;
  const server = mappableServer(serverUrl);
  if (!server || !cachedHost) return null;
  return server.host === cachedHost ? server.host : null;
}

/**
 * Async probe (after `ready`): does 127.0.0.1:<port> complete a TLS handshake whose certificate
 * is valid for the server's domain? Resolves 'local' (yes), 'refused' (nothing listens there),
 * 'other' (something else, a bad certificate, a timeout) or 'n/a' (not a mappable server / off).
 */
function probeLocalServer(serverUrl, { env = process.env, timeoutMs = PROBE_TIMEOUT_MS, connect = tls.connect } = {}) {
  if (isDisabled(env)) return Promise.resolve('n/a');
  const server = mappableServer(serverUrl);
  if (!server) return Promise.resolve('n/a');
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const done = (verdict) => {
      if (settled) return;
      settled = true;
      try {
        socket && socket.destroy();
      } catch {
        // ignore
      }
      resolve(verdict);
    };
    try {
      socket = connect({ host: '127.0.0.1', port: server.port, servername: server.host, rejectUnauthorized: true });
    } catch {
      done('other');
      return;
    }
    socket.setTimeout(timeoutMs, () => done('other'));
    socket.once('secureConnect', () => done(socket.authorized ? 'local' : 'other'));
    socket.once('error', (err) => done(err && err.code === 'ECONNREFUSED' ? 'refused' : 'other'));
  });
}

/** Chromium `--host-resolver-rules` value that sends `host` to this PC. */
function hostResolverRule(host) {
  return `MAP ${host} 127.0.0.1`;
}

module.exports = {
  cachedLocalServer,
  probeLocalServer,
  loadLocalServerCache,
  saveLocalServerCache,
  hostResolverRule,
  mappableServer,
  isDisabled,
};
