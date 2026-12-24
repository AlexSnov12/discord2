import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';

/** Methods that never change state: no CSRF check. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `Sec-Fetch-Site` values a browser sends for requests the page itself made (or the user typed). */
const OWN_FETCH_SITES = new Set(['same-origin', 'none']);

function originHost(origin: string): string | null {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Decides whether a state-changing request may go on.
 *
 * SameSite=Lax treats every subdomain of the same parent domain as «same site», so a page on a sibling
 * subdomain could send simple POSTs (file uploads, logout, voice/leave…) with the user's cookie. Browsers
 * always send `Origin` on such requests, and modern ones `Sec-Fetch-Site` too, so:
 *  - with `Origin`: it must be this request's own host or one of ALLOWED_ORIGINS (`null` is refused);
 *  - without `Origin`: refused only when `Sec-Fetch-Site` says another site sent it. Native clients that
 *    send neither (the Android app's CallService, scripts with a bearer token) are not browsers and cannot
 *    be driven by another page, so they pass.
 * The web app, Electron and the Android WebView load the page from the server's own origin, so their
 * requests are same-origin.
 */
export function isAllowedStateChange(
  request: Pick<FastifyRequest, 'method' | 'headers'>,
  allowedOrigins: readonly string[],
): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return true;
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    const normalized = origin.replace(/\/+$/, '');
    if (allowedOrigins.includes(normalized)) return true;
    const host = originHost(normalized);
    const ownHost = request.headers.host?.toLowerCase();
    return host !== null && ownHost !== undefined && host === ownHost;
  }
  const site = request.headers['sec-fetch-site'];
  if (typeof site === 'string' && site.length > 0) return OWN_FETCH_SITES.has(site.toLowerCase());
  return true;
}

/** Refuses (403) state-changing `/api/*` requests sent from another origin. See `isAllowedStateChange`. */
export function registerCsrfGuard(app: FastifyInstance, config: Pick<AppConfig, 'allowedOrigins'>): void {
  app.addHook('onRequest', async (request, reply) => {
    if (isAllowedStateChange(request, config.allowedOrigins)) return;
    request.log.warn({ origin: request.headers.origin, site: request.headers['sec-fetch-site'] }, 'cross-origin request refused');
    return reply.code(403).send({ error: 'Cross-origin request refused' });
  });
}
