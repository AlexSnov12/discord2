import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { register, sessionCookie, testConfig } from './helpers.js';

describe('Diagnostics API', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()?.close();
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    const app = buildApp(testConfig());
    await app.ready();
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/api/diagnostics' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects non-admin members with 403', async () => {
    const app = buildApp(testConfig());
    await app.ready();
    apps.push(app);
    await register(app, 'admin', 'secret1234');
    const memberRes = await register(app, 'friend', 'secret1234');
    const memberCookie = sessionCookie(memberRes);

    const res = await app.inject({
      method: 'GET',
      url: '/api/diagnostics',
      headers: { cookie: memberCookie },
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns live process, database, wsHub, and livekit status for admin', async () => {
    const app = buildApp(testConfig());
    await app.ready();
    apps.push(app);
    const adminRes = await register(app, 'admin', 'secret1234');
    const adminCookie = sessionCookie(adminRes);

    const res = await app.inject({
      method: 'GET',
      url: '/api/diagnostics',
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.timestamp).toBeTypeOf('string');
    expect(body.process.memoryMB.rss).toBeGreaterThan(0);
    expect(body.database.counts.users).toBe(1);
    expect(body.database.counts.channels).toBe(2);
    expect(body.wsHub.playlist.queueLength).toBe(0);
    expect(body.livekit).toHaveProperty('ok');
    expect(Array.isArray(body.livekit.rooms)).toBe(true);
  });
});
