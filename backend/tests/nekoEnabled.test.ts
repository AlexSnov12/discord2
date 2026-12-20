import { createServer } from 'node:http';
import { describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/index.js';
import { buildRestApp, INVITE, registerAndGetCookie, testConfig } from './helpers.js';

const BASE_ENV: NodeJS.ProcessEnv = {
  JWT_SECRET: 'test-secret-that-is-long-enough-123',
  SERVER_INVITE_CODE: INVITE,
  LIVEKIT_API_KEY: 'devkey',
  LIVEKIT_API_SECRET: 'devsecret-devsecret-devsecret-0001',
};

describe('NEKO_ENABLED and NEKO_PUERTO_INTERNO', () => {
  it('defaults NEKO_ENABLED to true and parses false values', () => {
    expect(loadConfig({ ...BASE_ENV }).nekoEnabled).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: '' }).nekoEnabled).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: 'true' }).nekoEnabled).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: '1' }).nekoEnabled).toBe(true);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: 'false' }).nekoEnabled).toBe(false);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: '0' }).nekoEnabled).toBe(false);
    expect(loadConfig({ ...BASE_ENV, NEKO_ENABLED: 'off' }).nekoEnabled).toBe(false);
  });

  it('derives nekoInternalUrl from NEKO_PUERTO_INTERNO (default 8080) unless NEKO_INTERNAL_URL is set', () => {
    expect(loadConfig({ ...BASE_ENV }).nekoInternalUrl).toBe('http://127.0.0.1:8080');
    expect(loadConfig({ ...BASE_ENV, NEKO_PUERTO_INTERNO: '18080' }).nekoInternalUrl).toBe('http://127.0.0.1:18080');
    expect(
      loadConfig({ ...BASE_ENV, NEKO_PUERTO_INTERNO: '18080', NEKO_INTERNAL_URL: 'http://127.0.0.1:19090/' }).nekoInternalUrl,
    ).toBe('http://127.0.0.1:19090');
    expect(() => loadConfig({ ...BASE_ENV, NEKO_PUERTO_INTERNO: '70000' })).toThrow(/NEKO_PUERTO_INTERNO/);
  });

  it('exposes enabled in /api/media/neko-config and never contacts port 8080 when NEKO_ENABLED is false', async () => {
    let hits = 0;
    const otherServiceOnPort = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 'wrong-service' }));
    });
    await new Promise<void>((resolve) => otherServiceOnPort.listen(0, '127.0.0.1', resolve));
    const port = (otherServiceOnPort.address() as { port: number }).port;

    try {
      const enabledApp = await buildRestApp(
        testConfig({ nekoEnabled: true, nekoInternalUrl: `http://127.0.0.1:${port}` }),
      );
      try {
        const cookie = await registerAndGetCookie(enabledApp.app, 'ana');
        const res = await enabledApp.app.inject({
          method: 'GET',
          url: '/api/media/neko-config',
          headers: { cookie },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ enabled: true, path: '/neko/' });
        expect(hits).toBeGreaterThan(0);
      } finally {
        await enabledApp.app.close();
      }

      hits = 0;
      const disabledApp = await buildRestApp(
        testConfig({ nekoEnabled: false, nekoInternalUrl: `http://127.0.0.1:${port}`, nekoAdminPassword: 'secret' }),
      );
      try {
        const cookie = await registerAndGetCookie(disabledApp.app, 'ana');
        const res = await disabledApp.app.inject({
          method: 'GET',
          url: '/api/media/neko-config',
          headers: { cookie },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ enabled: false, path: '/neko/' });
        expect(res.json()).not.toHaveProperty('login');
        expect(hits).toBe(0);
      } finally {
        await disabledApp.app.close();
      }
    } finally {
      await new Promise((resolve) => otherServiceOnPort.close(resolve));
    }
  });

  it('exposes nekoEnabled in the WebSocket hello message', async () => {
    for (const nekoEnabled of [true, false]) {
      const app = buildApp(testConfig({ nekoEnabled }), ':memory:');
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as { port: number }).port;
      const cookie = await registerAndGetCookie(app, 'ana');
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
      try {
        const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
          ws.once('error', reject);
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
            if (msg.type === 'hello') resolve(msg);
          });
        });
        expect(hello.nekoEnabled).toBe(nekoEnabled);
      } finally {
        ws.terminate();
        await app.close();
      }
    }
  });
});
