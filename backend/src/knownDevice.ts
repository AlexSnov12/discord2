import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { AppConfig } from './config.js';

/**
 * «Known device» cookie: proof that this browser/app already signed in to an account. It lets its owner past the
 * per-account login brake (routes/auth.ts), so nobody can lock an account out just by knowing its name. It is not
 * a credential: it carries no session and the password is still required. Survives logout on purpose.
 *
 * Value: up to MAX_ACCOUNTS entries `<userId>:<mac>` joined by `|`, where mac = HMAC-SHA256(JWT_SECRET,
 * "known-device:<userId>") truncated. Changing JWT_SECRET forgets every device (harmless).
 */
const MAX_ACCOUNTS = 5;
const MAC_LENGTH = 22;
const MAX_AGE_SEC = 60 * 60 * 24 * 365;

export function knownDeviceCookieName(config: Pick<AppConfig, 'cookieSecure'>): string {
  return config.cookieSecure ? '__Host-d2_known' : 'd2_known';
}

function macFor(userId: number, secret: string): string {
  return createHmac('sha256', secret).update(`known-device:${userId}`).digest('base64url').slice(0, MAC_LENGTH);
}

function parse(raw: string | undefined): Array<{ userId: number; mac: string }> {
  if (!raw) return [];
  const out: Array<{ userId: number; mac: string }> = [];
  for (const part of raw.split('|').slice(0, MAX_ACCOUNTS)) {
    const m = /^(\d{1,12}):([A-Za-z0-9_-]{1,64})$/.exec(part);
    if (m) out.push({ userId: Number(m[1]), mac: m[2]! });
  }
  return out;
}

export function hasKnownDevice(
  cookies: Record<string, string | undefined> | undefined,
  userId: number,
  config: Pick<AppConfig, 'cookieSecure' | 'jwtSecret'>,
): boolean {
  const expected = Buffer.from(macFor(userId, config.jwtSecret));
  return parse(cookies?.[knownDeviceCookieName(config)]).some((e) => {
    if (e.userId !== userId) return false;
    const given = Buffer.from(e.mac);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** Adds `userId` to this device's cookie (most recent first, at most MAX_ACCOUNTS accounts). */
export function rememberKnownDevice(
  reply: FastifyReply,
  cookies: Record<string, string | undefined> | undefined,
  userId: number,
  config: Pick<AppConfig, 'cookieSecure' | 'jwtSecret'>,
): void {
  const others = parse(cookies?.[knownDeviceCookieName(config)]).filter((e) => e.userId !== userId);
  const entries = [{ userId, mac: macFor(userId, config.jwtSecret) }, ...others].slice(0, MAX_ACCOUNTS);
  reply.setCookie(knownDeviceCookieName(config), entries.map((e) => `${e.userId}:${e.mac}`).join('|'), {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: MAX_AGE_SEC,
  });
}
