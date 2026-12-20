import { randomBytes } from 'node:crypto';
import type { AppConfig } from './config.js';

export interface NekoMemberInput {
  id: number;
  username: string;
  displayName?: string | null;
  isAdmin: boolean;
  avatarUrl: string | null;
}

export interface NekoLogin {
  usr: string;
  pwd: string;
  /** Seconds the password stays valid; after that the member's password is changed again. */
  expiresInSec: number;
}

/** Neko member name of a Discord 2 user. */
export function nekoUsername(userId: number): string {
  return `u${userId}`;
}

/** A fresh random password nobody else knows (URL-safe: it travels as `?pwd=`). */
export function randomNekoPassword(): string {
  return randomBytes(24).toString('base64url');
}

/** Neko loads avatars with `new URL()`, so it needs an absolute http(s) URL. */
export function absoluteAvatarUrl(
  config: AppConfig,
  avatarRef: string | null,
  headers: { host?: string; 'x-forwarded-host'?: string; 'x-forwarded-proto'?: string },
  protocol: string,
): string | null {
  if (!avatarRef) return null;
  const publicOrigin = config.allowedOrigins[0];
  if (publicOrigin) return `${publicOrigin}${avatarRef}`;
  const host = headers['x-forwarded-host'] ?? headers.host;
  if (!host) return null;
  return `${headers['x-forwarded-proto'] ?? protocol}://${host}${avatarRef}`;
}

async function call(base: string, path: string, init: RequestInit & { token?: string }): Promise<Response> {
  const { token, ...rest } = init;
  return fetch(`${base}${path}`, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(4000),
  });
}

/** Logs in to Neko as `admin`; returns the bearer token or null. */
async function adminToken(config: AppConfig): Promise<string | null> {
  if (!config.nekoEnabled || !config.nekoAdminPassword) return null;
  const login = await call(config.nekoInternalUrl, '/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: config.nekoAdminPassword }),
  });
  if (!login.ok) return null;
  const { token } = (await login.json()) as { token?: string };
  return token ?? null;
}

async function setMemberPassword(config: AppConfig, token: string, usr: string, password: string): Promise<boolean> {
  const res = await call(config.nekoInternalUrl, `/api/members/${usr}/password`, {
    method: 'POST',
    token,
    body: JSON.stringify({ password }),
  });
  return res.ok;
}

/**
 * Creates or updates the Neko member for a Discord 2 user (provider `object`, which accepts
 * writes) so Neko shows their name and avatar, and gives it `password`. Returns false when
 * Neko is unreachable or not configured; callers should degrade gracefully.
 *
 * Members get Neko admin rights only if they are Discord 2 admins (kick, lock the room, take
 * control from others); everybody else can watch, ask for control, use the clipboard and
 * share media, which is what the shared browser needs.
 */
export async function provisionNekoMember(
  config: AppConfig,
  user: NekoMemberInput,
  avatarUrl: string | null,
  password: string,
): Promise<boolean> {
  const base = config.nekoInternalUrl;
  const usr = nekoUsername(user.id);
  const profile = {
    name: user.displayName || user.username,
    avatar: avatarUrl ?? '',
    is_admin: user.isAdmin,
    can_login: true,
    can_connect: true,
    can_watch: true,
    can_host: true,
    can_share_media: true,
    can_access_clipboard: true,
    sends_inactive_cursor: true,
    can_see_inactive_cursors: true,
  };
  try {
    const token = await adminToken(config);
    if (!token) return false;

    const existing = await call(base, `/api/members/${usr}`, { method: 'GET', token });
    if (existing.status === 404 || existing.status === 400) {
      const created = await call(base, '/api/members', {
        method: 'POST',
        token,
        body: JSON.stringify({ username: usr, password, profile }),
      });
      return created.ok;
    }
    if (!existing.ok) return false;
    const updated = await call(base, `/api/members/${usr}`, { method: 'POST', token, body: JSON.stringify(profile) });
    if (!updated.ok) return false;
    return await setMemberPassword(config, token, usr, password);
  } catch {
    return false;
  }
}

/**
 * Short-lived Neko auto-login. Each `issue` gives the member a new random password (the
 * previous one stops working) and, `config.nekoLoginTtlSec` later, replaces it with another
 * random one nobody receives. So the `?usr=&pwd=` the iframe needs is only good for a moment:
 * a copied link, the browser history or a log line no longer opens Neko as that user.
 * An already open Neko session is not affected by later password changes.
 */
export class NekoLogins {
  private readonly expiry = new Map<number, ReturnType<typeof setTimeout>>();
  /** Per-user queue so two tabs asking at once cannot interleave their Neko API calls. */
  private readonly chains = new Map<number, Promise<unknown>>();
  private closed = false;

  constructor(
    private readonly config: AppConfig,
    private readonly newPassword: () => string = randomNekoPassword,
  ) {}

  private serial<T>(userId: number, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(userId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.catch(() => undefined);
    this.chains.set(userId, tail);
    void tail.then(() => {
      if (this.chains.get(userId) === tail) this.chains.delete(userId);
    });
    return next;
  }

  /** Provisions the member with a fresh password and returns it, or null if Neko is unavailable. */
  issue(user: NekoMemberInput, avatarUrl: string | null): Promise<NekoLogin | null> {
    return this.serial(user.id, async () => {
      if (this.closed || !this.config.nekoEnabled || !this.config.nekoAdminPassword) return null;
      const pwd = this.newPassword();
      if (!(await provisionNekoMember(this.config, user, avatarUrl, pwd))) return null;
      this.scheduleExpiry(user.id);
      return { usr: nekoUsername(user.id), pwd, expiresInSec: this.config.nekoLoginTtlSec };
    });
  }

  /** Replaces the member's password right away (the last issued one stops working). */
  expire(userId: number): Promise<boolean> {
    const timer = this.expiry.get(userId);
    if (timer) clearTimeout(timer);
    this.expiry.delete(userId);
    return this.serial(userId, async () => {
      try {
        const token = await adminToken(this.config);
        return token ? await setMemberPassword(this.config, token, nekoUsername(userId), this.newPassword()) : false;
      } catch {
        return false;
      }
    });
  }

  private scheduleExpiry(userId: number): void {
    const old = this.expiry.get(userId);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.expiry.delete(userId);
      if (!this.closed) void this.expire(userId);
    }, this.config.nekoLoginTtlSec * 1000);
    timer.unref?.();
    this.expiry.set(userId, timer);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.expiry.values()) clearTimeout(timer);
    this.expiry.clear();
  }
}
