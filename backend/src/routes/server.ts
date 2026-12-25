import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import {
  CLIENT_HEADER,
  detectSessionDevice,
  extractToken,
  requireAuth,
  resolveSession,
  setSessionCookie,
  verifyToken,
} from '../auth.js';
import { APP_NAME } from '../brand.js';
import { rememberKnownDevice } from '../knownDevice.js';

/** A handoff link works once and only for this long: it only has to survive one redirect. */
export const HANDOFF_TTL_MS = 60_000;
/** Pending handoffs kept at once; the oldest are dropped beyond this. */
const HANDOFF_MAX_PENDING = 500;
/**
 * Pending handoffs per user: a new one drops that user's oldest, so nobody can push other people's codes out of
 * the table by asking for codes in a loop.
 */
export const HANDOFF_MAX_PER_USER = 3;
export const HANDOFF_PATH = '/api/auth/handoff';
export const MOVE_PATH = '/api/server/move';

interface Handoff {
  token: string;
  userId: number;
  /** Value of the binding cookie set on the browser that asked for the code, or null when none could be set. */
  binding: string | null;
  expiresAt: number;
}

export interface IssuedHandoff {
  code: string;
  binding: string | null;
}

/**
 * One-time codes that carry a session from one address of this server to another (same backend, same database).
 * The code maps to the session token itself, so the session (its id, lifetime and place in «Sesiones abiertas»)
 * stays the same: only the cookie is set again on the new host.
 *
 * When both addresses share a parent domain, each code is also bound to the browser that asked for it: that
 * browser gets a random value in an HttpOnly cookie for the parent domain, and the code only works together with
 * it. A code copied elsewhere (a link pasted in the chat, a script that read it) is useless on its own.
 */
export class HandoffStore {
  private readonly pending = new Map<string, Handoff>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(token: string, userId: number, bind = false): IssuedHandoff {
    this.prune();
    const mine = [...this.pending].filter(([, entry]) => entry.userId === userId);
    for (const [code] of mine.slice(0, Math.max(0, mine.length - HANDOFF_MAX_PER_USER + 1))) this.pending.delete(code);
    while (this.pending.size >= HANDOFF_MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const code = randomBytes(24).toString('base64url');
    const binding = bind ? randomBytes(24).toString('base64url') : null;
    this.pending.set(code, { token, userId, binding, expiresAt: this.now() + HANDOFF_TTL_MS });
    return { code, binding };
  }

  /** Whether `code` is pending and needs a binding cookie (without using it up). */
  isBound(code: string): boolean {
    return Boolean(this.pending.get(code)?.binding);
  }

  /**
   * Returns the token once; a second use, an unknown or an expired code give null. A bound code also needs the
   * matching binding value: a wrong or missing one gives null and uses the code up.
   */
  consume(code: string, binding?: string | null): string | null {
    const entry = this.pending.get(code);
    if (!entry) return null;
    this.pending.delete(code);
    if (entry.expiresAt <= this.now()) return null;
    if (entry.binding && !sameSecret(entry.binding, binding)) return null;
    return entry.token;
  }

  private prune(): void {
    const now = this.now();
    for (const [code, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(code);
  }
}

function sameSecret(expected: string, given: string | null | undefined): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Name of the cookie that binds a handoff code to the browser that asked for it. */
export function handoffCookieName(config: Pick<AppConfig, 'cookieSecure'>): string {
  return config.cookieSecure ? '__Secure-d2_handoff' : 'd2_handoff';
}

/** Host name without the port, lower case. */
function hostnameOf(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
}

/**
 * Where the binding cookie can live so that both addresses receive it:
 *  - `''`: the same host name (only the port changes); a host-only cookie reaches both, since cookies ignore ports;
 *  - a parent domain both share (`example.com` for `yo.example.com` → `concord.example.com`), at least two labels;
 *  - null: nothing in common (IP addresses, unrelated domains), so the code cannot be bound.
 * A parent that is a public suffix (two subdomains of a dynamic DNS provider) makes the browser drop the cookie:
 * HANDOFF_BIND_COOKIE=false turns the binding off for such setups.
 */
export function sharedCookieDomain(requestHost: string | undefined, publicHost: string | null): string | null {
  if (!requestHost || !publicHost) return null;
  const a = hostnameOf(requestHost);
  const b = hostnameOf(publicHost);
  if (!a || !b || isIP(a) || isIP(b)) return null;
  if (a === b) return '';
  const la = a.split('.');
  const lb = b.split('.');
  const common: string[] = [];
  while (la.length && lb.length && la[la.length - 1] === lb[lb.length - 1]) {
    common.unshift(la.pop()!);
    lb.pop();
  }
  return common.length >= 2 ? common.join('.') : null;
}

/**
 * Whether the navigation that brings a handoff code looks like a real move (Fetch Metadata headers):
 *  - browser and desktop app: the page on the old address navigates by script to `/api/server/move`, which
 *    redirects here: `Sec-Fetch-Site: same-site`, without `Sec-Fetch-User` (no click);
 *  - Android app: the shell loads the link itself (`WebView.loadUrl`): `Sec-Fetch-Site: none`. Shells from 2.14
 *    add `X-Discord2-Client`; older ones send no `Sec-Fetch-User`.
 * Never valid: `cross-site` (a link on another site), `same-origin` (a link inside the app on this address) or no
 * header at all. A code bound to the browser (see HandoffStore) only needs to rule those out; an unbound one also
 * refuses clicks and typed or pasted links (`Sec-Fetch-User: ?1`), which is how a planted link is opened.
 * Fetch Metadata only protects the visitor: whoever holds a code can forge these headers from their own client.
 */
export function isHandoffNavigation(
  headers: Record<string, string | string[] | undefined>,
  bound: boolean,
): boolean {
  const one = (name: string) => {
    const v = headers[name];
    return (Array.isArray(v) ? v[0] : v)?.trim().toLowerCase();
  };
  const site = one('sec-fetch-site');
  if (site !== 'same-site' && site !== 'none') return false;
  if (bound) return true;
  const clicked = one('sec-fetch-user') === '?1';
  if (site === 'same-site') return !clicked;
  const fromShell = detectSessionDevice(undefined, headers[CLIENT_HEADER]).client === 'android';
  return fromShell || !clicked;
}

/** Host (`name[:port]`) of an origin, lower case; null if it is not a URL. */
function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

/** True when the request already arrived on the public origin (nothing to move). */
function onPublicOrigin(request: FastifyRequest, publicOrigin: string): boolean {
  return request.headers.host?.toLowerCase() === hostOf(publicOrigin);
}

/**
 * Where the site lives and how clients move to it (PUBLIC_ORIGIN, e.g. from yo.example.com:18178 to
 * concord.example.com behind Cloudflare) without signing in again:
 *
 *  - `GET /api/server` (public, CORS *): `{ name, publicOrigin, livekitUrl }`. The web app reads it on start; from another
 *    origin it also checks that the public origin answers before moving.
 *  - `GET /api/server/move`: on an old address, a plain navigation (browser, desktop app) that ends on the public
 *    origin. With a valid session it goes through `/api/auth/handoff`, which sets the same session there.
 *  - `POST /api/server/handoff` (signed in, Android app only): `{ url }`, the handoff link, for the Android app,
 *    which cannot follow a redirect to another host and changes its server natively (`Shell.setServer({ url, next })`).
 *  - `GET /api/auth/handoff?token=…`: on the public origin, consumes the one-time code, sets the session cookie (and
 *    the «known device» one) and goes to `/`. An unknown, used, unbound or out-of-place code just goes to `/` (the
 *    login screen); so does a code for another account when this browser already has a session here.
 */
export function registerServerRoutes(app: FastifyInstance, db: DB, config: AppConfig, store = new HandoffStore()): void {
  const publicOrigin = config.publicOrigin;
  const publicHost = publicOrigin ? hostOf(publicOrigin) : null;
  const bindingCookie = handoffCookieName(config);

  /**
   * The handoff link for the session token of this request, or null without a valid session. When it can, it also
   * sets the binding cookie on this browser (see HandoffStore).
   */
  const handoffUrl = (request: FastifyRequest, reply: FastifyReply): string | null => {
    if (!publicOrigin) return null;
    const token = extractToken(request.cookies, request.headers.authorization, config);
    const session = token ? resolveSession(token, db, config) : null;
    if (!token || !session) return null;
    const domain = config.handoffBindCookie ? sharedCookieDomain(request.headers.host, publicHost) : null;
    const issued = store.issue(token, session.user.id, domain !== null);
    if (issued.binding !== null) {
      reply.setCookie(bindingCookie, issued.binding, {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.cookieSecure,
        path: HANDOFF_PATH,
        maxAge: Math.ceil(HANDOFF_TTL_MS / 1000),
        ...(domain ? { domain } : {}),
      });
    }
    return `${publicOrigin}${HANDOFF_PATH}?token=${issued.code}`;
  };

  app.get('/api/server', async (_request, reply) => {
    reply.header('Cache-Control', 'no-cache').header('Access-Control-Allow-Origin', '*');
    return { name: APP_NAME, publicOrigin, livekitUrl: config.livekitPublicUrl };
  });

  app.get(MOVE_PATH, async (request, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (!publicOrigin || onPublicOrigin(request, publicOrigin)) return reply.redirect('/', 302);
    return reply.redirect(handoffUrl(request, reply) ?? `${publicOrigin}/`, 302);
  });

  // Only the Android app needs the code as data (it changes its server natively). Browsers and the desktop app
  // move with GET /api/server/move, whose redirect a page script cannot read: refusing them here keeps a script
  // injected into the page from turning the HttpOnly session into a code it could send elsewhere.
  // The check is the shell's User-Agent marker, which page scripts cannot change in a browser.
  app.post('/api/server/handoff', { onRequest: requireAuth(db, config) }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!publicOrigin || onPublicOrigin(request, publicOrigin)) {
      return reply.code(409).send({ error: 'Already on the public address' });
    }
    if (detectSessionDevice(request.headers['user-agent']).client !== 'android') {
      return reply.code(403).send({ error: 'Only the Android app moves this way; others use GET /api/server/move' });
    }
    const url = handoffUrl(request, reply);
    if (!url) return reply.code(401).send({ error: 'Not signed in' });
    return { url, origin: publicOrigin, next: url.slice(publicOrigin.length) };
  });

  app.get<{ Querystring: { token?: string } }>(
    HANDOFF_PATH,
    { schema: { querystring: { type: 'object', properties: { token: { type: 'string', maxLength: 64 } } } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
      const code = request.query.token;
      // Only a move started by this server (isHandoffNavigation); anything else leaves the code unused.
      const token =
        code && isHandoffNavigation(request.headers, store.isBound(code))
          ? store.consume(code, request.cookies[bindingCookie])
          : null;
      const claims = token ? verifyToken(token, config.jwtSecret) : null;
      if (token && claims && resolveSession(token, db, config)) {
        // A valid session of another account already open here stays: a code never swaps the account under
        // someone's feet (login CSRF / session fixation).
        const current = resolveSession(extractToken(request.cookies, undefined, config), db, config);
        const remainingSec = Math.floor((claims.expiresAt - Date.now()) / 1000);
        if ((!current || current.user.id === claims.id) && remainingSec > 0) {
          setSessionCookie(reply, token, config, remainingSec);
          // The code proves this browser had the session: it is a known device here too (knownDevice.ts).
          rememberKnownDevice(reply, request.cookies, claims.id, config);
        }
      }
      return reply.redirect('/', 302);
    },
  );
}
