import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import type { AppConfig } from './config.js';
import type { DB } from './db.js';
import { createLimiter } from './limiter.js';

export type Role = 'admin' | 'member';

export interface AuthUser {
  id: number;
  username: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
    /** Id of the login session (`auth_sessions.id`) the request was authenticated with. */
    sessionId: string | null;
  }
}

/**
 * Session cookie. With Secure cookies (production) it carries the `__Host-` prefix: the browser only accepts it
 * from this exact origin, Secure, with `Path=/` and no `Domain`, so a sibling subdomain of the same parent domain
 * cannot plant or overwrite it. Without HTTPS (development) browsers refuse `__Host-`, so the plain name is used.
 */
export const LEGACY_SESSION_COOKIE = 'd2_session';
export const HOST_SESSION_COOKIE = '__Host-d2_session';
/** Kept for callers that only need the development name. */
export const SESSION_COOKIE = LEGACY_SESSION_COOKIE;

export function sessionCookieName(config: Pick<AppConfig, 'cookieSecure'>): string {
  return config.cookieSecure ? HOST_SESSION_COOKIE : LEGACY_SESSION_COOKIE;
}

/** Name shown to others (chat, presence, calls): the display name when set, else the username. */
export function visibleName(user: Pick<AuthUser, 'username' | 'displayName'>): string {
  return user.displayName?.trim() || user.username;
}

// ---------------------------------------------------------------------------
// Passwords (scrypt, asynchronous)
// ---------------------------------------------------------------------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

/**
 * scrypt runs on libuv's thread pool (4 threads by default), shared with file I/O and DNS.
 * At most this many hashes run at once so a burst of logins can neither block the event loop
 * (the old scryptSync did) nor starve the rest of the pool.
 */
export const PASSWORD_HASH_CONCURRENCY = 2;
const hashLimiter = createLimiter(PASSWORD_HASH_CONCURRENCY);

function scryptAsync(password: string, salt: Buffer, keyLen: number, opts: ScryptOptions): Promise<Buffer> {
  return hashLimiter.run(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        scrypt(password.normalize('NFKC'), salt, keyLen, opts, (err, key) => (err ? reject(err) : resolve(key)));
      }),
  );
}

/** Hash format: `scrypt$N$r$p$<salt b64>$<hash b64>` */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nStr, rStr, pStr, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (![N, r, p].every((v) => Number.isInteger(v) && v > 0)) return false;
  const expected = Buffer.from(hashB64, 'base64');
  if (expected.length === 0) return false;
  try {
    const actual = await scryptAsync(password, Buffer.from(saltB64, 'base64'), expected.length, {
      N,
      r,
      p,
      maxmem: 64 * 1024 * 1024,
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** Hash used to equalize login timing for unknown usernames (same cost, same queue). */
let dummyHash: Promise<string> | null = null;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(password, await dummyHash);
}

/** Constant-time string comparison (hashes both sides so lengths match). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// JWT (HS256, built-in crypto)
// ---------------------------------------------------------------------------

const JWT_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

function hmac(data: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

/** Verified token claims; `sessionId` is null for tokens issued before sessions existed. */
export interface TokenClaims extends AuthUser {
  sessionId: string | null;
  /** Expiry of the token (ms since epoch). */
  expiresAt: number;
}

export function signToken(
  payload: AuthUser,
  secret: string,
  ttlSec = 60 * 60 * 24 * 30,
  sessionId: string | null = null,
): string {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      sub: payload.id,
      username: payload.username,
      role: payload.role,
      ...(sessionId ? { sid: sessionId } : {}),
      iat: now,
      exp: now + ttlSec,
    }),
  ).toString('base64url');
  const signingInput = `${JWT_HEADER}.${body}`;
  return `${signingInput}.${hmac(signingInput, secret).toString('base64url')}`;
}

export function verifyToken(token: string, secret: string): TokenClaims | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts as [string, string, string];
  if (header !== JWT_HEADER) return null; // pins alg=HS256, rejects alg=none
  const expected = hmac(`${header}.${body}`, secret);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) return null;
    if (typeof claims.sub !== 'number' || typeof claims.username !== 'string') return null;
    if (claims.role !== 'admin' && claims.role !== 'member') return null;
    const sessionId = typeof claims.sid === 'string' && claims.sid.length > 0 ? claims.sid : null;
    return { id: claims.sub, username: claims.username, role: claims.role, sessionId, expiresAt: claims.exp * 1000 };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Login sessions (revocable): every token carries `sid`, which must exist in auth_sessions
// ---------------------------------------------------------------------------

/** Which client opened a session: the browser/desktop window, or the Android app. */
export type SessionClient = 'web' | 'android';

export interface SessionDevice {
  client: SessionClient;
  /** Readable device name for the sessions list (e.g. "Android 14 · Pixel 6"), or null. */
  label: string | null;
}

/**
 * Marker the Android shell appends to the WebView's User-Agent: `Discord2Android/<version> (<model>; Android <n>)`.
 * The shell writes the model itself because the WebView may report a reduced User-Agent ("Android 10; K").
 */
const ANDROID_SHELL_UA = /\bDiscord2Android\/[\w.+-]{1,32}(?: \(([^;()]{1,60}); Android ([\d.]{1,10})\))?/;

/** Header the Android shell sends with the HTML request (`X-Discord2-Client: android/<version>`). */
export const CLIENT_HEADER = 'x-discord2-client';
const ANDROID_CLIENT_HEADER = /^android\/[\w.+-]{1,32}$/i;

/**
 * Tells the Android app from a browser by the shell's header or its User-Agent marker (either is enough: the
 * header only reaches requests the shell itself makes, the User-Agent reaches all of them).
 *
 * NOT a security boundary: anyone can send either one. It only decides the lifetime and the label of a session
 * that still needs the user's own password, i.e. someone can at most make *their own* session last
 * MOBILE_SESSION_TTL_SEC instead of SESSION_TTL_SEC. Sessions stay revocable (logout, password change,
 * DELETE /api/auth/sessions/:id).
 */
export function detectSessionDevice(userAgent: string | undefined, clientHeader?: string | string[]): SessionDevice {
  const m = userAgent ? ANDROID_SHELL_UA.exec(userAgent) : null;
  const header = Array.isArray(clientHeader) ? clientHeader[0] : clientHeader;
  const fromHeader = typeof header === 'string' && ANDROID_CLIENT_HEADER.test(header.trim());
  if (!m && !fromHeader) return { client: 'web', label: null };
  const model = m?.[1]?.trim();
  const label = model ? `${model} · Android ${m![2]}` : 'Android';
  return { client: 'android', label };
}

/** Lifetime of a session of this client: Android sessions last longer and slide on every app start. */
export function sessionTtlFor(client: SessionClient, config: Pick<AppConfig, 'sessionTtlSec' | 'mobileSessionTtlSec'>): number {
  return client === 'android' ? config.mobileSessionTtlSec : config.sessionTtlSec;
}

/** Creates a login session for `userId` and returns its id (goes into the token as `sid`). */
export function createSession(
  db: DB,
  userId: number,
  ttlSec: number,
  device: SessionDevice = { client: 'web', label: null },
): string {
  const id = randomBytes(18).toString('base64url');
  const now = Date.now();
  db.prepare(
    'INSERT INTO auth_sessions (id, user_id, created_at, expires_at, client, label) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, userId, now, now + ttlSec * 1000, device.client, device.label);
  return id;
}

/** Client and expiry of a session (null when it no longer exists). */
export function sessionInfo(db: DB, sessionId: string): { client: SessionClient; expiresAt: number } | null {
  const row = db.prepare('SELECT client, expires_at AS expiresAt FROM auth_sessions WHERE id = ?').get(sessionId) as
    | { client: string; expiresAt: number }
    | undefined;
  if (!row) return null;
  return { client: row.client === 'android' ? 'android' : 'web', expiresAt: row.expiresAt };
}

/** Ends a session: tokens carrying this `sid` stop working. Returns true if it existed. */
export function revokeSession(db: DB, sessionId: string): boolean {
  return db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(sessionId).changes > 0;
}

/** Moves a session's expiry forward (used when a new token is issued for it). */
export function extendSession(db: DB, sessionId: string, ttlSec: number): void {
  db.prepare('UPDATE auth_sessions SET expires_at = ? WHERE id = ?').run(Date.now() + ttlSec * 1000, sessionId);
}

/** True while the session exists and has not expired. */
export function isSessionActive(db: DB, sessionId: string): boolean {
  return Boolean(db.prepare('SELECT 1 FROM auth_sessions WHERE id = ? AND expires_at > ?').get(sessionId, Date.now()));
}

export function pruneExpiredSessions(db: DB): void {
  db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(Date.now());
}

// ---------------------------------------------------------------------------
// Session resolution & Fastify guards
// ---------------------------------------------------------------------------

/**
 * Extracts a raw token from the session cookie or `Authorization: Bearer`. The `__Host-` cookie wins; the old
 * `d2_session` is still read (unless `legacySessionCookie` is off) so sessions opened before the rename keep
 * working until `migrateLegacySessionCookie` moves them.
 */
export function extractToken(
  cookies: Record<string, string | undefined> | undefined,
  authorization?: string,
  config: Pick<AppConfig, 'cookieSecure' | 'legacySessionCookie'> = { cookieSecure: false, legacySessionCookie: true },
): string | null {
  const primary = cookies?.[sessionCookieName(config)];
  if (primary) return primary;
  if (config.cookieSecure && config.legacySessionCookie) {
    const legacy = cookies?.[LEGACY_SESSION_COOKIE];
    if (legacy) return legacy;
  }
  if (authorization?.startsWith('Bearer ')) return authorization.slice(7).trim() || null;
  return null;
}

export interface ResolvedSession {
  user: AuthUser;
  sessionId: string;
}

/**
 * Verifies a token, checks that its login session is still open (not logged out, not expired)
 * and re-reads the user from the DB so deleted users are rejected and role changes take effect
 * immediately. Tokens without a session id (issued before 2.6.0) are refused: they could never
 * be revoked, so their owners sign in once more.
 */
export function resolveSession(token: string | null, db: DB, config: AppConfig): ResolvedSession | null {
  if (!token) return null;
  const claims = verifyToken(token, config.jwtSecret);
  if (!claims?.sessionId) return null;
  const row = db
    .prepare(
      // No avatar here: it is a data URI of up to 180 KB and this runs on every authenticated
      // request (HLS segments, sticker images…). Use avatarCache(db) where it is needed.
      `SELECT u.id, u.username, u.display_name AS displayName, u.role
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.user_id = ? AND s.expires_at > ?`,
    )
    .get(claims.sessionId, claims.id, Date.now()) as AuthUser | undefined;
  return row ? { user: row, sessionId: claims.sessionId } : null;
}

export function resolveUser(token: string | null, db: DB, config: AppConfig): AuthUser | null {
  return resolveSession(token, db, config)?.user ?? null;
}

export function requireAuth(db: DB, config: AppConfig): onRequestAsyncHookHandler {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    const session = resolveSession(extractToken(request.cookies, request.headers.authorization, config), db, config);
    if (!session) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    request.user = session.user;
    request.sessionId = session.sessionId;
  };
}

export function requireAdmin(db: DB, config: AppConfig): onRequestAsyncHookHandler {
  const auth = requireAuth(db, config);
  return async function (this: unknown, request: FastifyRequest, reply: FastifyReply) {
    await auth.call(this as never, request, reply);
    if (reply.sent) return reply;
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ error: 'Forbidden' });
    }
  };
}

export function setSessionCookie(reply: FastifyReply, token: string, config: AppConfig, ttlSec = config.sessionTtlSec): void {
  reply.setCookie(sessionCookieName(config), token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: ttlSec,
  });
  clearLegacySessionCookie(reply, config);
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(sessionCookieName(config), { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' });
  clearLegacySessionCookie(reply, config);
}

/** Drops the pre-`__Host-` cookie (only when the new name is in use, i.e. with Secure cookies). */
function clearLegacySessionCookie(reply: FastifyReply, config: AppConfig): void {
  if (sessionCookieName(config) === LEGACY_SESSION_COOKIE) return;
  reply.clearCookie(LEGACY_SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' });
}

/**
 * Moves a session from the old `d2_session` cookie to `__Host-d2_session` without signing the user out: same
 * token, same remaining lifetime. Only valid tokens are moved (a cookie planted from a sibling subdomain with a
 * bad token is just ignored). Call it from an `onRequest` hook.
 */
export function migrateLegacySessionCookie(request: FastifyRequest, reply: FastifyReply, config: AppConfig): void {
  if (!config.cookieSecure || !config.legacySessionCookie) return;
  const cookies = request.cookies;
  const legacy = cookies?.[LEGACY_SESSION_COOKIE];
  if (!legacy || cookies?.[HOST_SESSION_COOKIE]) return;
  const claims = verifyToken(legacy, config.jwtSecret);
  if (!claims?.sessionId) return;
  const remainingSec = Math.floor((claims.expiresAt - Date.now()) / 1000);
  if (remainingSec <= 0) return;
  setSessionCookie(reply, legacy, config, remainingSec);
}
