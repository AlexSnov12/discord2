'use strict';

const { allowedLivekitHosts } = require('./policy');

/**
 * Which LiveKit hosts the engine may join for the configured server (policy.js, `join_room`).
 * The shell asks the server itself (`GET <server>/api/server` → `livekitUrl`) from the main
 * process, so a script in the page cannot change the answer. A good answer is kept per origin; a
 * failure is not, and meanwhile only the server's own host is allowed.
 */
const FETCH_TIMEOUT_MS = 5000;

function announcedLivekitUrl(body) {
  const url = body && typeof body === 'object' ? body.livekitUrl : null;
  return typeof url === 'string' && /^wss?:\/\//i.test(url) ? url : null;
}

/**
 * `fetchJson(url, { signal })` resolves the parsed JSON body of a GET (rejects on HTTP errors).
 * Returns `hostsFor(origin)` → Promise<Set<string>>.
 */
function createLivekitHosts({ fetchJson, timeoutMs = FETCH_TIMEOUT_MS, log = () => undefined }) {
  const known = new Map();

  return async function hostsFor(origin) {
    if (!origin) return new Set();
    if (known.has(origin)) return known.get(origin);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = await fetchJson(`${origin}/api/server`, { signal: controller.signal });
      const hosts = allowedLivekitHosts(origin, announcedLivekitUrl(body));
      known.set(origin, hosts);
      return hosts;
    } catch (err) {
      log(`[desktop] could not ask ${origin} for its LiveKit address: ${err && err.message ? err.message : err}`);
      return allowedLivekitHosts(origin, null);
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { createLivekitHosts, announcedLivekitUrl };
