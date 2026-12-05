import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { AppConfig } from './config.js';
import type { DB } from './db.js';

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
  }
}

export const SESSION_COOKIE = 'd2_session';

// ---------------------------------------------------------------------------
// Passwords (scrypt)
// ---------------------------------------------------------------------------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

/** Hash format: `scrypt$N$r$p$<salt b64>$<hash b64>` */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize('NFKC'), salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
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
    const actual = scryptSync(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, {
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

/** Pre-computed hash used to equalize login timing for unknown usernames. */
const DUMMY_HASH = hashPassword(randomBytes(16).toString('hex'));
export function burnPasswordCheck(password: string): void {
  verifyPassword(password, DUMMY_HASH);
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

export function signToken(payload: AuthUser, secret: string, ttlSec = 60 * 60 * 24 * 30): string {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({ sub: payload.id, username: payload.username, role: payload.role, iat: now, exp: now + ttlSec }),
  ).toString('base64url');
  const signingInput = `${JWT_HEADER}.${body}`;
  return `${signingInput}.${hmac(signingInput, secret).toString('base64url')}`;
}

export function verifyToken(token: string, secret: string): AuthUser | null {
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
    return { id: claims.sub, username: claims.username, role: claims.role };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session resolution & Fastify guards
// ---------------------------------------------------------------------------

/** Extracts a raw token from the session cookie or `Authorization: Bearer`. */
export function extractToken(cookies: Record<string, string | undefined> | undefined, authorization?: string): string | null {
  const fromCookie = cookies?.[SESSION_COOKIE];
  if (fromCookie) return fromCookie;
  if (authorization?.startsWith('Bearer ')) return authorization.slice(7).trim() || null;
  return null;
}

/**
 * Verifies a token and re-reads the user from the DB so deleted users are
 * rejected and role changes take effect immediately.
 */
export function resolveUser(token: string | null, db: DB, config: AppConfig): AuthUser | null {
  if (!token) return null;
  const claims = verifyToken(token, config.jwtSecret);
  if (!claims) return null;
  const row = db
    .prepare('SELECT id, username, display_name AS displayName, avatar_url AS avatarUrl, role FROM users WHERE id = ?')
    .get(claims.id) as AuthUser | undefined;
  return row ?? null;
}

export function requireAuth(db: DB, config: AppConfig): preHandlerAsyncHookHandler {
  return async function (request: FastifyRequest, reply: FastifyReply) {
    const user = resolveUser(extractToken(request.cookies, request.headers.authorization), db, config);
    if (!user) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
    request.user = user;
  };
}

export function requireAdmin(db: DB, config: AppConfig): preHandlerAsyncHookHandler {
  const auth = requireAuth(db, config);
  return async function (this: unknown, request: FastifyRequest, reply: FastifyReply) {
    await auth.call(this as never, request, reply);
    if (reply.sent) return reply;
    if (request.user?.role !== 'admin') {
      return reply.code(403).send({ error: 'Forbidden' });
    }
  };
}

export function setSessionCookie(reply: FastifyReply, token: string, config: AppConfig): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: config.sessionTtlSec,
  });
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/' });
}
