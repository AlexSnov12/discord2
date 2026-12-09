import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { decodeAvatar } from '../avatar.js';
import {
  type AuthUser,
  type Role,
  burnPasswordCheck,
  clearSessionCookie,
  hashPassword,
  requireAdmin,
  requireAuth,
  safeEqual,
  setSessionCookie,
  signToken,
  verifyPassword,
} from '../auth.js';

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

export function registerAuthRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  if (!app.hasRequestDecorator('user')) app.decorateRequest('user', null);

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

  const issueSession = (user: AuthUser) => signToken(user, config.jwtSecret, config.sessionTtlSec);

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

      if (typeof inviteCode !== 'string' || !safeEqual(inviteCode, config.inviteCode)) {
        return reply.code(403).send({ error: 'Invalid invite code' });
      }

      const passwordHash = hashPassword(password);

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

      const token = issueSession(user);
      setSessionCookie(reply, token, config);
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
      const row = findUser.get(username) as (AuthUser & { password_hash: string }) | undefined;

      if (!row) {
        burnPasswordCheck(password); // equalize timing with the "wrong password" path
        return reply.code(401).send({ error: 'Invalid credentials' });
      }
      if (!verifyPassword(password, row.password_hash)) {
        return reply.code(401).send({ error: 'Invalid credentials' });
      }

      const user: AuthUser = {
        id: row.id,
        username: row.username,
        displayName: row.displayName ?? null,
        avatarUrl: row.avatarUrl ?? null,
        role: row.role,
      };
      const token = issueSession(user);
      setSessionCookie(reply, token, config);
      return reply.send({ user, token });
    },
  );

  app.post('/api/auth/logout', async (_request, reply) => {
    clearSessionCookie(reply, config);
    return reply.send({ ok: true });
  });

  const avatarOf = db.prepare('SELECT avatar_url AS avatarUrl FROM users WHERE id = ?');
  app.get<{ Params: { id: string } }>(
    '/api/users/:id/avatar',
    { preHandler: requireAuth(db, config) },
    async (request, reply) => {
      const id = Number(request.params.id);
      const row = Number.isInteger(id) ? (avatarOf.get(id) as { avatarUrl: string | null } | undefined) : undefined;
      const avatar = decodeAvatar(row?.avatarUrl);
      if (!avatar) return reply.code(404).send({ error: 'Avatar not found' });
      return reply
        .header('Content-Type', avatar.mime)
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff')
        .send(avatar.data);
    },
  );

  app.get('/api/auth/me', { preHandler: requireAuth(db, config) }, async (request) => {
    const { id, username, displayName = null, avatarUrl = null, role } = request.user!;
    return { id, username, displayName, avatarUrl, role };
  });

  app.patch<{
    Body: { username?: string; displayName?: string | null; avatarUrl?: string | null };
  }>(
    '/api/auth/profile',
    {
      preHandler: requireAuth(db, config),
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

      let nextAvatarUrl = current.avatarUrl ?? null;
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
      const updated: AuthUser = {
        id: current.id,
        username: nextUsername,
        displayName: nextDisplayName,
        avatarUrl: nextAvatarUrl,
        role: current.role,
      };
      const token = issueSession(updated);
      setSessionCookie(reply, token, config);
      return reply.send({ user: updated });
    },
  );

  app.get('/api/auth/invite-info', { preHandler: requireAdmin(db, config) }, async () => {
    return { inviteCode: config.inviteCode };
  });
}
