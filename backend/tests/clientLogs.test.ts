import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import {
  ClientLogStore,
  cleanClient,
  cleanEvent,
  MAX_EVENTS_PER_BATCH,
  sanitizeText,
  USER_EVENTS_PER_WINDOW,
  USER_WINDOW_MS,
} from '../src/clientLogs.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'd2-clientlogs-'));
  dirs.push(dir);
  return dir;
};
const readLines = (dir: string, day = '2026-12-26') =>
  readFileSync(join(dir, `${day}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('sanitizeText', () => {
  it('removes IPs, e-mails, tokens, URL paths and account names', () => {
    const out = sanitizeText(
      'ICE failed 192.168.1.20:18178 and 2001:db8::1 for ana@example.com token eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0abc.c2lnbmF0dXJlMTIz ' +
        'at https://user:pw@concord.example.com/api/voice/token?room=x#y key ' +
        'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8 /home/ana/app.js C:\\Users\\Ana\\x',
    );
    expect(out).not.toMatch(/192\.168|2001:db8|ana@|eyJ|user:pw|\/api\/voice|room=x|a1b2c3d4e5f6|\/home\/ana|Users\\Ana/);
    expect(out).toContain('[ip]');
    expect(out).toContain('[email]');
    expect(out).toContain('https://concord.example.com/…');
    expect(out).toContain('/home/[usuario]');
  });

  it('keeps ordinary technical text and cuts long text', () => {
    expect(sanitizeText('NotAllowedError: Permission denied (code 0)')).toBe('NotAllowedError: Permission denied (code 0)');
    expect(sanitizeText('12:30:05')).toBe('12:30:05');
    expect([...sanitizeText('x'.repeat(1000))].length).toBeLessThanOrEqual(300);
  });
});

describe('cleanEvent / cleanClient', () => {
  it('accepts the schema and drops sensitive or odd fields', () => {
    const e = cleanEvent(
      {
        t: NOW - 1000,
        lvl: 'error',
        area: 'voz',
        ev: 'join_failed',
        d: {
          msg: 'timeout',
          rttMs: 123.45678,
          relay: true,
          token: 'abc',
          password: 'x',
          remoteIp: '1.2.3.4',
          ip: '1.2.3.4',
          message: 'hola',
          fileName: 'a.txt',
          skip: 3,
          nested: { a: 1 },
          'bad key': 1,
          nan: Number.NaN,
        },
      },
      NOW,
    );
    expect(e).toEqual({
      t: NOW - 1000,
      lvl: 'error',
      area: 'voz',
      ev: 'join_failed',
      d: { msg: 'timeout', rttMs: 123.457, relay: true, skip: 3, nan: null },
    });
  });

  it('refuses unknown areas and bad names, and fixes far-off clocks and levels', () => {
    expect(cleanEvent({ area: 'otra', ev: 'x' }, NOW)).toBeNull();
    expect(cleanEvent({ area: 'voz', ev: 'Mal Nombre' }, NOW)).toBeNull();
    expect(cleanEvent('x', NOW)).toBeNull();
    expect(cleanEvent({ area: 'voz', ev: 'x', t: 0, lvl: 'fatal' }, NOW)).toEqual({ t: NOW, lvl: 'info', area: 'voz', ev: 'x' });
  });

  it('keeps known platforms and a clean version only', () => {
    expect(cleanClient({ platform: 'android', version: '2.14.0', os: 'Android 14' })).toEqual({
      platform: 'android',
      version: '2.14.0',
      os: 'Android 14',
    });
    expect(cleanClient({ platform: 'hack', version: '<script>' })).toEqual({ platform: 'desconocido', version: null, os: null });
  });
});

describe('ClientLogStore', () => {
  it('writes one JSON line per event with user, client and receive time', async () => {
    const dir = tempDir();
    const store = new ClientLogStore({ dir, retentionDays: 14, maxBytesPerDay: 1024 * 1024 }, () => NOW);
    const res = await store.add(7, {
      client: { platform: 'web', version: '2.14.0' },
      events: [{ area: 'voz', ev: 'joined', t: NOW, d: { ms: 820 } }, { area: 'nope', ev: 'x' }],
    });
    expect(res).toEqual({ stored: 1, dropped: 1 });
    expect(readLines(dir)).toEqual([
      { t: NOW, lvl: 'info', area: 'voz', ev: 'joined', d: { ms: 820 }, rt: NOW, u: 7, cli: { platform: 'web', version: '2.14.0', os: null } },
    ]);
  });

  it('limits a batch, a user per window and a day by size', async () => {
    const dir = tempDir();
    let now = NOW;
    const store = new ClientLogStore({ dir, retentionDays: 14, maxBytesPerDay: 1024 * 1024 }, () => now);
    const many = (n: number) => Array.from({ length: n }, () => ({ area: 'app', ev: 'tick' }));
    expect((await store.add(1, { events: many(MAX_EVENTS_PER_BATCH + 50) })).stored).toBe(MAX_EVENTS_PER_BATCH);
    let total = MAX_EVENTS_PER_BATCH;
    while (total < USER_EVENTS_PER_WINDOW) total += (await store.add(1, { events: many(MAX_EVENTS_PER_BATCH) })).stored;
    expect(total).toBe(USER_EVENTS_PER_WINDOW);
    expect((await store.add(1, { events: many(5) })).stored).toBe(0);
    expect((await store.add(2, { events: many(5) })).stored).toBe(5);
    now += USER_WINDOW_MS;
    expect((await store.add(1, { events: many(5) })).stored).toBe(5);

    const small = tempDir();
    const capped = new ClientLogStore({ dir: small, retentionDays: 14, maxBytesPerDay: 400 }, () => NOW);
    const r = await capped.add(1, { events: many(20) });
    expect(r.stored).toBeGreaterThan(0);
    expect(r.stored).toBeLessThan(20);
    expect(readFileSync(join(small, '2026-12-26.jsonl')).length).toBeLessThanOrEqual(400);
    expect((await capped.add(1, { events: many(1) })).stored).toBe(0);
  });

  it('deletes day files past the retention and leaves other files', async () => {
    const dir = tempDir();
    for (const name of ['2026-12-01.jsonl', '2026-12-12.jsonl', '2026-12-13.jsonl', 'notas.txt']) writeFileSync(join(dir, name), '');
    const store = new ClientLogStore({ dir, retentionDays: 14, maxBytesPerDay: 1024 * 1024 }, () => NOW);
    await store.add(1, { events: [{ area: 'app', ev: 'x' }] });
    expect(readdirSync(dir).sort()).toEqual(['2026-12-13.jsonl', '2026-12-26.jsonl', 'notas.txt']);
  });
});

describe('client logs API', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });
  const makeApp = async (enabled = true) => {
    const dir = tempDir();
    const base = testConfig();
    const app = buildApp(testConfig({ clientLogs: { ...base.clientLogs, enabled, dir } }));
    await app.ready();
    apps.push(app);
    const cookie = await registerAndGetCookie(app, 'ana');
    return { app, cookie, dir };
  };
  const post = (app: FastifyInstance, payload: unknown, cookie?: string) =>
    app.inject({ method: 'POST', url: '/api/client-logs', payload: payload as object, headers: cookie ? { cookie } : {} });

  it('needs a session and stores what a user sends', async () => {
    const { app, cookie, dir } = await makeApp();
    expect((await post(app, { events: [] })).statusCode).toBe(401);
    const res = await post(app, { client: { platform: 'android' }, events: [{ area: 'pantalla', ev: 'share_started', d: { fps: 30 } }] }, cookie);
    expect(res.statusCode).toBe(204);
    const day = readdirSync(dir).find((n) => n.endsWith('.jsonl'))!;
    const [line] = readFileSync(join(dir, day), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(line).toMatchObject({ area: 'pantalla', ev: 'share_started', d: { fps: 30 }, cli: { platform: 'android' } });
    expect(typeof line.u).toBe('number');
  });

  it('tells the apps the settings, and refuses logs when turned off', async () => {
    const on = await makeApp();
    const cfg = await on.app.inject({ method: 'GET', url: '/api/client-logs/config', headers: { cookie: on.cookie } });
    expect(cfg.json()).toEqual({ enabled: true, flushSec: 30, retentionDays: 14 });

    const off = await makeApp(false);
    expect((await post(off.app, { events: [{ area: 'app', ev: 'x' }] }, off.cookie)).statusCode).toBe(404);
    expect(readdirSync(off.dir)).toEqual([]);
  });

  it('refuses a body over the size limit', async () => {
    const { app, cookie } = await makeApp();
    const res = await post(app, { events: [{ area: 'app', ev: 'x', d: { pad: 'x'.repeat(70 * 1024) } }] }, cookie);
    expect(res.statusCode).toBe(413);
  });
});
