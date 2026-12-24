import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { avatarCache } from '../avatar.js';
import {
  type AuthUser,
  type Role,
  burnPasswordCheck,
  clearSessionCookie,
  CLIENT_HEADER,
  createSession,
  detectSessionDevice,
  extendSession,
  extractToken,
  hashPassword,
  pruneExpiredSessions,
  requireAdmin,
  requireAuth,
  revokeSession,
  safeEqual,
  sessionInfo,
  sessionTtlFor,
  setSessionCookie,
  signToken,
  verifyPassword,
  verifyToken,
  visibleName,
} from '../auth.js';
import { FailureCounter } from '../limiter.js';
import { hasKnownDevice, rememberKnownDevice } from '../knownDevice.js';

/** An Android session is renewed by /api/auth/me at most this often. */
const SESSION_RENEW_EVERY_SEC = 60 * 60;

const USERNAME_PATTERN = '^[A-Za-z0-9_.-]{3,32}$';

interface RegisterBody {
  username: string;
  password: string;
  inviteCode?: string;
}

interface LoginBody {
  username: string;
  password: string;
}

const credentialsProps = {
  username: { type: 'string', pattern: USERNAME_PATTERN },
  password: { type: 'string', minLength: 8, maxLength: 128 },
} as const;

export interface AuthRouteHooks {
  /** Called after a session of `userId` is revoked (logout) so its WebSockets and calls are closed. */
  onSessionRevoked?: (sessionId: string, userId: number) => void;
  /** Called after a profile change (name, username or avatar) so it reaches chat, presence and calls. */
  onProfileUpdated?: (user: AuthUser) => void;
  /**
   * Called after a password change revoked every other session of `userId`, so their open
   * WebSockets are closed (`keepSessionId` is the session that made the change).
   */
  onOtherSessionsRevoked?: (userId: number, keepSessionId: string) => void;
}

interface PasswordBody {
  currentPassword: string;
  newPassword: string;
}

export function registerAuthRoutes(app: FastifyInstance, db: DB, config: AppConfig, hooks: AuthRouteHooks = {}): void {
  if (!app.hasRequestDecorator('user')) app.decorateRequest('user', null);
  if (!app.hasRequestDecorator('sessionId')) app.decorateRequest('sessionId', null);

  // Brute-force brakes: failed logins (and sign-ups with a wrong invite code) per client IP, and
  // failed logins per username. Only failures count, so a household behind one IP is not blocked.
  const windowMs = config.loginFailureWindowSec * 1000;
  const ipFailures = new FailureCounter(config.loginMaxFailuresPerIp, windowMs);
  const userFailures = new FailureCounter(config.loginMaxFailuresPerUser, windowMs);
  const tooMany = (reply: FastifyReply, waitMs: number) =>
    reply
      .code(429)
      .header('retry-after', Math.ceil(waitMs / 1000))
      .send({ error: 'Too many failed attempts, try again later', retryAfterSec: Math.ceil(waitMs / 1000) });

  const findUser = db.prepare(
    'SELECT id, username, display_name AS displayName, avatar_url AS avatarUrl, role, password_hash FROM users WHERE username = ?',
  );
  const findUserByNameExcludingId = db.prepare(
    'SELECT id FROM users WHERE username = ? AND id != ?',
  );
  const updateProfileStmt = db.prepare(
    'UPDATE users SET username = ?, display_name = ?, avatar_url = ? WHERE id = ?',
  );
  const countUsers = db.prepare('SELECT COUNT(*) AS n FROM users');
  const countAdmins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  const insertUser = db.prepare('INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)');
  const passwordHashOf = db.prepare('SELECT password_hash FROM users WHERE id = ?');
  const updatePasswordStmt = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?');
  const revokeOtherSessions = db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id != ?');
  // Wrong "current password" attempts per account and per IP: a stolen session cannot be used
  // to brute-force the password (same limits as the login).
  const passwordFailures = new FailureCounter(config.loginMaxFailuresPerUser, windowMs);

  /**
   * Opens a new login session for the device that sent the request (Android app or browser, see
   * detectSessionDevice: a hint, not a security boundary), sets the cookie and returns the token.
   */
  const issueSession = (user: AuthUser, reply: FastifyReply, request: FastifyRequest) => {
    pruneExpiredSessions(db);
    const device = detectSessionDevice(request.headers['user-agent'], request.headers[CLIENT_HEADER]);
    const ttlSec = sessionTtlFor(device.client, config);
    const sessionId = createSession(db, user.id, ttlSec, device);
    const token = signToken(user, config.jwtSecret, ttlSec, sessionId);
    setSessionCookie(reply, token, config, ttlSec);
    rememberKnownDevice(reply, request.cookies, user.id, config);
    return token;
  };

  /** Renews an existing session for its own lifetime and re-issues the cookie with `user`'s claims. */
  const renewSession = (user: AuthUser, sessionId: string, reply: FastifyReply) => {
    const ttlSec = sessionTtlFor(sessionInfo(db, sessionId)?.client ?? 'web', config);
    extendSession(db, sessionId, ttlSec);
    const token = signToken(user, config.jwtSecret, ttlSec, sessionId);
    setSessionCookie(reply, token, config, ttlSec);
    return token;
  };

  app.post<{ Body: RegisterBody }>(
    '/api/auth/register',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'password'],
          properties: { ...credentialsProps, inviteCode: { type: 'string', maxLength: 256 } },
        },
      },
    },
    async (request, reply) => {
      const { username, password, inviteCode } = request.body;
      const ipKey = `ip:${request.ip}`;
      const ipWait = ipFailures.blockedFor(ipKey);
      if (ipWait > 0) return tooMany(reply, ipWait);

      if (typeof inviteCode !== 'string' || !safeEqual(inviteCode, config.inviteCode)) {
        ipFailures.fail(ipKey);
        return reply.code(403).send({ error: 'Invalid invite code' });
      }

      const passwordHash = await hashPassword(password);

      // better-sqlite3 is synchronous, so this transaction is atomic: the
      // "first user is admin" check cannot race with a concurrent register.
      const create = db.transaction((): AuthUser | null => {
        if (findUser.get(username)) return null;
        // Privileged sign-up is only for the initial setup: the first account, or the
        // ADMIN_USERNAME account while no admin exists yet. Once there is an admin, that name
        // registers as a plain member (whoever knows the invite code could otherwise claim it).
        const isFirst = (countUsers.get() as { n: number }).n === 0;
        const isConfiguredAdmin =
          config.adminUsername !== null &&
          config.adminUsername.toLowerCase() === username.toLowerCase() &&
          (countAdmins.get() as { n: number }).n === 0;
        const role: Role = isFirst || isConfiguredAdmin ? 'admin' : 'member';
        const id = Number(insertUser.run(username, passwordHash, role, Date.now()).lastInsertRowid);
        return { id, username, role };
      });

      const user = create();
      if (!user) {
        return reply.code(409).send({ error: 'Username already taken' });
      }

      const token = issueSession(user, reply, request);
      return reply.code(201).send({ user, token });
    },
  );

  app.post<{ Body: LoginBody }>(
    '/api/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'password'],
          properties: {
            username: { type: 'string', maxLength: 64 },
            password: { type: 'string', maxLength: 256 },
          },
        },
      },
    },
    async (request, reply) => {
      const { username, password } = request.body;
      const ipKey = `ip:${request.ip}`;
      const userKey = `user:${username.toLowerCase()}`;
      const row = findUser.get(username) as (AuthUser & { password_hash: string }) | undefined;
      // A device that already signed in to this account (signed «known device» cookie) is not held back by
      // the per-account brake: whoever floods an account name with wrong passwords cannot lock its owner out.
      // The per-IP brake still applies to everyone.
      const knownDevice = row !== undefined && hasKnownDevice(request.cookies, row.id, config);
      const wait = Math.max(ipFailures.blockedFor(ipKey), knownDevice ? 0 : userFailures.blockedFor(userKey));
      if (wait > 0) return tooMany(reply, wait);

      // Unknown users go through the same scrypt (and the same queue) as a wrong password,
      // so the response time does not reveal which usernames exist.
      const ok = row ? await verifyPassword(password, row.password_hash) : (await burnPasswordCheck(password), false);
      if (!row || !ok) {
        ipFailures.fail(ipKey);
        if (!knownDevice) userFailures.fail(userKey);
        return reply.code(401).send({ error: 'Invalid credentials' });
      }
      userFailures.clear(userKey);

      const user: AuthUser = {
        id: row.id,
        username: row.username,
        displayName: row.displayName ?? null,
        avatarUrl: row.avatarUrl ?? null,
        role: row.role,
      };
      const token = issueSession(user, reply, request);
      return reply.send({ user, token });
    },
  );

  /**
   * Ends the current session (cookie or `Authorization: Bearer`): the token stops working on
   * every route and the session's WebSockets are closed. Always succeeds, even when the token
   * was already invalid, so the client can always clear its state.
   */
  app.post('/api/auth/logout', async (request, reply) => {
    const claims = verifyToken(extractToken(request.cookies, request.headers.authorization, config) ?? '', config.jwtSecret);
    if (claims?.sessionId && revokeSession(db, claims.sessionId)) {
      try {
        hooks.onSessionRevoked?.(claims.sessionId, claims.id);
      } catch (err) {
        request.log.error({ err }, 'failed to close the WebSockets of a revoked session');
      }
    }
    clearSessionCookie(reply, config);
    return reply.send({ ok: true });
  });

  const avatars = avatarCache(db);
  app.get<{ Params: { id: string } }>(
    '/api/users/:id/avatar',
    { onRequest: requireAuth(db, config) },
    async (request, reply) => {
      const id = Number(request.params.id);
      const avatar = Number.isInteger(id) ? avatars.image(id) : null;
      if (!avatar) return reply.code(404).send({ error: 'Avatar not found' });
      return reply
        .header('Content-Type', avatar.mime)
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff')
        .send(avatar.data);
    },
  );

  // Everyone registered, for the members panel (who is online comes from `presence:state`).
  // Only public profile fields: the visible name, the avatar link and the role.
  const listUsers = db.prepare(
    'SELECT id, username, display_name AS displayName, role FROM users ORDER BY id',
  );
  app.get('/api/users', { onRequest: requireAuth(db, config) }, async () => {
    const rows = listUsers.all() as Array<{ id: number; username: string; displayName: string | null; role: string }>;
    const users = rows
      .map((u) => ({ id: u.id, username: visibleName(u), avatarUrl: avatars.ref(u.id), role: u.role }))
      .sort((a, b) => a.username.localeCompare(b.username));
    return { users };
  });

  app.get('/api/auth/me', { onRequest: requireAuth(db, config) }, async (request, reply) => {
    const { id, username, displayName = null, role } = request.user!;
    // The profile editor needs the data URI itself (it sends it back unchanged).
    const avatarUrl = avatars.dataUri(id);
    // Android sessions slide: every app start (which asks /me) pushes the expiry forward, at most once an hour,
    // so a phone in regular use is never logged out. Browser sessions keep their fixed lifetime.
    const info = sessionInfo(db, request.sessionId!);
    if (info?.client === 'android' && info.expiresAt < Date.now() + (config.mobileSessionTtlSec - SESSION_RENEW_EVERY_SEC) * 1000) {
      renewSession(request.user!, request.sessionId!, reply);
    }
    return { id, username, displayName, avatarUrl, role };
  });

  // The signed-in user's open sessions (one per device), to see them and close a lost phone's.
  const listSessions = db.prepare(
    `SELECT id, client, label, created_at AS createdAt, expires_at AS expiresAt
       FROM auth_sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC`,
  );
  const ownSession = db.prepare('SELECT 1 FROM auth_sessions WHERE id = ? AND user_id = ?');
  app.get('/api/auth/sessions', { onRequest: requireAuth(db, config) }, async (request) => {
    const rows = listSessions.all(request.user!.id, Date.now()) as Array<{
      id: string;
      client: string;
      label: string | null;
      createdAt: number;
      expiresAt: number;
    }>;
    return { sessions: rows.map((r) => ({ ...r, current: r.id === request.sessionId })) };
  });
  app.delete<{ Params: { id: string } }>(
    '/api/auth/sessions/:id',
    { onRequest: requireAuth(db, config) },
    async (request, reply) => {
      const { id } = request.params;
      if (!ownSession.get(id, request.user!.id)) return reply.code(404).send({ error: 'Session not found' });
      revokeSession(db, id);
      try {
        hooks.onSessionRevoked?.(id, request.user!.id);
      } catch (err) {
        request.log.error({ err }, 'failed to close the WebSockets of a revoked session');
      }
      if (id === request.sessionId) clearSessionCookie(reply, config);
      return reply.send({ ok: true });
    },
  );

  app.patch<{
    Body: { username?: string; displayName?: string | null; avatarUrl?: string | null };
  }>(
    '/api/auth/profile',
    {
      onRequest: requireAuth(db, config),
      schema: {
        body: {
          type: 'object',
          properties: {
            username: { type: 'string', minLength: 3, maxLength: 32 },
            displayName: { type: ['string', 'null'], maxLength: 40 },
            avatarUrl: { type: ['string', 'null'], maxLength: 180000 },
          },
        },
      },
    },
    async (request, reply) => {
      const current = request.user!;
      const nextUsername =
        typeof request.body.username === 'string' ? request.body.username.trim() : current.username;
      if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(nextUsername)) {
        return reply.code(400).send({ error: 'Invalid username format' });
      }
      if (findUserByNameExcludingId.get(nextUsername, current.id)) {
        return reply.code(409).send({ error: 'Username already taken' });
      }

      const nextDisplayName =
        request.body.displayName === undefined
          ? (current.displayName ?? null)
          : request.body.displayName === null
            ? null
            : request.body.displayName.trim() || null;

      let nextAvatarUrl = avatars.dataUri(current.id);
      if (request.body.avatarUrl !== undefined) {
        if (request.body.avatarUrl === null || request.body.avatarUrl === '') {
          nextAvatarUrl = null;
        } else if (
          /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(request.body.avatarUrl)
        ) {
          nextAvatarUrl = request.body.avatarUrl;
        } else {
          return reply.code(400).send({ error: 'Invalid avatar image format' });
        }
      }

      updateProfileStmt.run(nextUsername, nextDisplayName, nextAvatarUrl, current.id);
      avatars.invalidate(current.id);
      const updated: AuthUser = {
        id: current.id,
        username: nextUsername,
        displayName: nextDisplayName,
        avatarUrl: nextAvatarUrl,
        role: current.role,
      };
      // Same login session, fresh claims (the username may have changed).
      renewSession(updated, request.sessionId!, reply);
      try {
        hooks.onProfileUpdated?.(updated);
      } catch (err) {
        request.log.error({ err }, 'failed to propagate a profile change');
      }
      return reply.send({ user: updated });
    },
  );

  /**
   * Changes the password of the signed-in user. The current password is required (and its
   * failures are rate limited like logins); the new one follows the sign-up rules and gets the
   * same scrypt hash. Every other login session of the account is closed, the current one stays
   * open with a fresh token.
   */
  app.post<{ Body: PasswordBody }>(
    '/api/auth/password',
    {
      onRequest: requireAuth(db, config),
      schema: {
        body: {
          type: 'object',
          required: ['currentPassword', 'newPassword'],
          properties: {
            currentPassword: { type: 'string', maxLength: 256 },
            newPassword: credentialsProps.password,
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      const sessionId = request.sessionId!;
      const { currentPassword, newPassword } = request.body;
      const ipKey = `ip:${request.ip}`;
      const userKey = `pwd:${user.id}`;
      const wait = Math.max(ipFailures.blockedFor(ipKey), passwordFailures.blockedFor(userKey));
      if (wait > 0) return tooMany(reply, wait);

      const row = passwordHashOf.get(user.id) as { password_hash: string } | undefined;
      if (!row || !(await verifyPassword(currentPassword, row.password_hash))) {
        ipFailures.fail(ipKey);
        passwordFailures.fail(userKey);
        // 403, not 401: the session is fine, only the confirmation failed.
        return reply.code(403).send({ error: 'Current password is incorrect' });
      }
      passwordFailures.clear(userKey);
      if (newPassword === currentPassword) {
        return reply.code(400).send({ error: 'The new password must be different' });
      }

      const passwordHash = await hashPassword(newPassword);
      const revoked = db.transaction(() => {
        updatePasswordStmt.run(passwordHash, user.id);
        return revokeOtherSessions.run(user.id, sessionId).changes;
      })();
      renewSession(user, sessionId, reply);
      try {
        hooks.onOtherSessionsRevoked?.(user.id, sessionId);
      } catch (err) {
        request.log.error({ err }, 'failed to close the WebSockets of revoked sessions');
      }
      return reply.send({ ok: true, revokedSessions: revoked });
    },
  );

  app.get('/api/auth/invite-info', { onRequest: requireAdmin(db, config) }, async () => {
    return { inviteCode: config.inviteCode, inviteBaseUrl: config.inviteBaseUrl };
  });
}
