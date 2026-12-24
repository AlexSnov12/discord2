import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { extractToken, requireAuth, resolveSession, setSessionCookie, verifyToken } from '../auth.js';
import { APP_NAME } from '../brand.js';

/** A handoff link works once and only for this long: it only has to survive one redirect. */
export const HANDOFF_TTL_MS = 60_000;
/** Pending handoffs kept at once; the oldest are dropped beyond this. */
const HANDOFF_MAX_PENDING = 500;
export const HANDOFF_PATH = '/api/auth/handoff';
export const MOVE_PATH = '/api/server/move';

interface Handoff {
  token: string;
  expiresAt: number;
}

/**
 * One-time codes that carry a session from one address of this server to another (same backend, same database).
 * The code maps to the session token itself, so the session (its id, lifetime and place in «Sesiones abiertas»)
 * stays the same: only the cookie is set again on the new host.
 */
export class HandoffStore {
  private readonly pending = new Map<string, Handoff>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(token: string): string {
    this.prune();
    while (this.pending.size >= HANDOFF_MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const code = randomBytes(24).toString('base64url');
    this.pending.set(code, { token, expiresAt: this.now() + HANDOFF_TTL_MS });
    return code;
  }

  /** Returns the token once; a second use, an unknown or an expired code give null. */
  consume(code: string): string | null {
    const entry = this.pending.get(code);
    if (!entry) return null;
    this.pending.delete(code);
    return entry.expiresAt > this.now() ? entry.token : null;
  }

  private prune(): void {
    const now = this.now();
    for (const [code, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(code);
  }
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
 *  - `GET /api/server` (public, CORS *): `{ name, publicOrigin }`. The web app reads it on start; from another
 *    origin it also checks that the public origin answers before moving.
 *  - `GET /api/server/move`: on an old address, a plain navigation (browser, desktop app) that ends on the public
 *    origin. With a valid session it goes through `/api/auth/handoff`, which sets the same session there.
 *  - `POST /api/server/handoff` (signed in): `{ url }`, the handoff link, for the Android app, which cannot follow a
 *    redirect to another host and changes its server natively (`Shell.setServer({ url, next })`).
 *  - `GET /api/auth/handoff?token=…`: on the public origin, consumes the one-time code, sets the session cookie and
 *    goes to `/`. An unknown or used code just goes to `/` (the login screen).
 */
export function registerServerRoutes(app: FastifyInstance, db: DB, config: AppConfig, store = new HandoffStore()): void {
  const publicOrigin = config.publicOrigin;

  /** The handoff link for the session token of this request, or null without a valid session. */
  const handoffUrl = (request: FastifyRequest): string | null => {
    if (!publicOrigin) return null;
    const token = extractToken(request.cookies, request.headers.authorization, config);
    if (!token || !resolveSession(token, db, config)) return null;
    return `${publicOrigin}${HANDOFF_PATH}?token=${store.issue(token)}`;
  };

  app.get('/api/server', async (_request, reply) => {
    reply.header('Cache-Control', 'no-cache').header('Access-Control-Allow-Origin', '*');
    return { name: APP_NAME, publicOrigin };
  });

  app.get(MOVE_PATH, async (request, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (!publicOrigin || onPublicOrigin(request, publicOrigin)) return reply.redirect('/', 302);
    return reply.redirect(handoffUrl(request) ?? `${publicOrigin}/`, 302);
  });

  app.post('/api/server/handoff', { onRequest: requireAuth(db, config) }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!publicOrigin || onPublicOrigin(request, publicOrigin)) {
      return reply.code(409).send({ error: 'Already on the public address' });
    }
    const url = handoffUrl(request);
    if (!url) return reply.code(401).send({ error: 'Not signed in' });
    return { url, origin: publicOrigin, next: url.slice(publicOrigin.length) };
  });

  app.get<{ Querystring: { token?: string } }>(
    HANDOFF_PATH,
    { schema: { querystring: { type: 'object', properties: { token: { type: 'string', maxLength: 64 } } } } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
      // Only a move started by this server: a link planted on another site must not sign the visitor in to
      // someone else's account. Same-site redirects (yo. → concord.), typed URLs and native loads are fine.
      const site = request.headers['sec-fetch-site'];
      const code = request.query.token;
      const token = code && site !== 'cross-site' ? store.consume(code) : null;
      const claims = token ? verifyToken(token, config.jwtSecret) : null;
      if (token && claims && resolveSession(token, db, config)) {
        const remainingSec = Math.floor((claims.expiresAt - Date.now()) / 1000);
        if (remainingSec > 0) setSessionCookie(reply, token, config, remainingSec);
      }
      return reply.redirect('/', 302);
    },
  );
}
