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
// Docker publishes Caddy's HTTPS port on the host, so the same site answers on 127.0.0.1. Before
// Chromium starts we check that 127.0.0.1:<port> presents a *valid certificate for the server's
// domain* (so it really is that server, not something else listening on the port) and, only then,
// map the domain to 127.0.0.1 with `--host-resolver-rules`. On any other PC nothing listens there
// (or the certificate does not match) and nothing changes. DISCORD2_LOCAL_SERVER=0 turns it off.
//
// The check must finish before `app.ready` (Chromium reads the switch when its network service
// starts), so it runs synchronously in a short-lived child process (Electron as Node).

const net = require('node:net');

const PROBE_TIMEOUT_MS = 600;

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

// Runs in the child: exit 0 only if 127.0.0.1:<port> completes a TLS handshake whose certificate
// is valid for <host> (system/Node CA store, hostname check).
const PROBE_SCRIPT = `
const tls = require('node:tls');
const [host, port, timeout] = process.argv.slice(-3);
const socket = tls.connect({ host: '127.0.0.1', port: Number(port), servername: host, rejectUnauthorized: true });
const done = (code) => { socket.destroy(); process.exit(code); };
socket.setTimeout(Number(timeout), () => done(3));
socket.once('secureConnect', () => done(socket.authorized ? 0 : 2));
socket.once('error', () => done(1));
`;

/**
 * Returns the host to map to 127.0.0.1 (`serverUrl`'s domain) when this PC serves that very site
 * on its loopback, otherwise null. Synchronous (blocks at most ~PROBE_TIMEOUT_MS + spawn time).
 */
function detectLocalServer(
  serverUrl,
  { env = process.env, execPath = process.execPath, spawnSync = require('node:child_process').spawnSync, timeoutMs = PROBE_TIMEOUT_MS } = {},
) {
  if (isDisabled(env)) return null;
  const server = mappableServer(serverUrl);
  if (!server) return null;
  let result;
  try {
    result = spawnSync(execPath, ['-e', PROBE_SCRIPT, server.host, String(server.port), String(timeoutMs)], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: timeoutMs + 1500,
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    return null;
  }
  return result && result.status === 0 ? server.host : null;
}

/** Chromium `--host-resolver-rules` value that sends `host` to this PC. */
function hostResolverRule(host) {
  return `MAP ${host} 127.0.0.1`;
}

module.exports = { detectLocalServer, hostResolverRule, mappableServer, isDisabled, PROBE_SCRIPT };
