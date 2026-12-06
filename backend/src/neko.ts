import { createHmac } from 'node:crypto';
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
}

/** Stable per-user Neko credentials: nobody types them, the iframe logs in with them. */
export function nekoCredentials(config: AppConfig, userId: number): NekoLogin {
  return {
    usr: `u${userId}`,
    pwd: createHmac('sha256', config.jwtSecret).update(`neko-member:${userId}`).digest('hex').slice(0, 32),
  };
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

/**
 * Creates or updates the Neko member for a Discord 2 user (provider `object`,
 * which accepts writes) so Neko shows their name and avatar. Returns false when
 * Neko is unreachable or not configured; callers should degrade gracefully.
 */
export async function provisionNekoMember(config: AppConfig, user: NekoMemberInput, avatarUrl: string | null): Promise<boolean> {
  if (!config.nekoAdminPassword) return false;
  const base = config.nekoInternalUrl;
  const { usr, pwd } = nekoCredentials(config, user.id);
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
    const login = await call(base, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: config.nekoAdminPassword }),
    });
    if (!login.ok) return false;
    const { token } = (await login.json()) as { token?: string };
    if (!token) return false;

    const existing = await call(base, `/api/members/${usr}`, { method: 'GET', token });
    if (existing.status === 404 || existing.status === 400) {
      const created = await call(base, '/api/members', {
        method: 'POST',
        token,
        body: JSON.stringify({ username: usr, password: pwd, profile }),
      });
      return created.ok;
    }
    if (!existing.ok) return false;
    const updated = await call(base, `/api/members/${usr}`, { method: 'POST', token, body: JSON.stringify(profile) });
    return updated.ok;
  } catch {
    return false;
  }
}
