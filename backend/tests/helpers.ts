import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import cookie from '@fastify/cookie';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createDatabase, type DB } from '../src/db.js';
import { registerAuthRoutes } from '../src/routes/auth.js';
import { registerChannelRoutes } from '../src/routes/channels.js';
import { registerMediaRoutes } from '../src/routes/media.js';
import { registerPlaylistRoutes } from '../src/routes/playlists.js';

export const INVITE = 'codigo-secreto';

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({
      JWT_SECRET: 'test-secret-that-is-long-enough-123',
      SERVER_INVITE_CODE: INVITE,
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'devsecret-devsecret-devsecret-0001',
      NEKO_PASSWORD: 'neko-user',
      NEKO_ADMIN_PASSWORD: 'neko-admin',
      // No ring song by default: tests must never download from YouTube (ringTone.test.ts sets one).
      CALL_RING_URL: '',
    }),
    dbPath: ':memory:',
    ...overrides,
  };
}

/** Minimal app with only the auth routes (used before buildApp exists). */
export async function buildAuthOnlyApp(config = testConfig()): Promise<{ app: FastifyInstance; db: DB }> {
  return buildRestApp(config, { channels: false });
}

/** App with REST routes only (no WebSocket hub). */
export async function buildRestApp(
  config = testConfig(),
  opts: { channels?: boolean } = {},
): Promise<{ app: FastifyInstance; db: DB }> {
  const db = createDatabase(':memory:');
  const app = Fastify();
  await app.register(cookie);
  registerAuthRoutes(app, db, config);
  if (opts.channels !== false) {
    registerChannelRoutes(app, db, config);
    registerMediaRoutes(app, db, config);
    registerPlaylistRoutes(app, db, config);
  }
  await app.ready();
  app.addHook('onClose', async () => db.close());
  return { app, db };
}

export function sessionCookie(res: LightMyRequestResponse): string {
  const c = res.cookies.find((ck) => ck.name === 'd2_session');
  if (!c) throw new Error('No d2_session cookie in response');
  return `d2_session=${c.value}`;
}

export async function register(
  app: FastifyInstance,
  username: string,
  password = 'contraseña-larga',
  inviteCode = INVITE,
): Promise<LightMyRequestResponse> {
  return app.inject({ method: 'POST', url: '/api/auth/register', payload: { username, password, inviteCode } });
}

export async function registerAndGetCookie(app: FastifyInstance, username: string): Promise<string> {
  const res = await register(app, username);
  if (res.statusCode !== 201) throw new Error(`register ${username} failed: ${res.statusCode} ${res.body}`);
  return sessionCookie(res);
}
