import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { DEFAULT_CALL_RING_URL, loadConfig } from '../src/config.js';
import { FALLBACK_RING_URL, RING_RETRY_AFTER_MS, RingTone } from '../src/ringTone.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const SONG = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';

/** yt-dlp stand-in: logs each call, takes a moment, writes `OggS…` to `-o` as .webm; "fail" URLs fail. */
function fakeYtDlp(dir: string): { bin: string; calls: () => string[] } {
  const bin = join(dir, 'yt-dlp');
  const log = join(dir, 'calls.log');
  writeFileSync(
    bin,
    `#!/bin/bash
echo "$*" >> "${log}"
last="\${@: -1}"
out=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift;; esac; shift; done
sleep 0.3
case "$last" in *fail*) exit 1;; esac
printf 'OggS-cancion' > "\${out//%(ext)s/webm}"
`,
  );
  chmodSync(bin, 0o755);
  return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

function quietLog() {
  const warnings: string[] = [];
  return { warnings, log: { info: () => undefined, warn: (_o: object, msg: string) => void warnings.push(msg) } };
}

describe('ring song cache', () => {
  const dirs: string[] = [];
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });
  const setup = (url: string | null = SONG) => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-ring-'));
    dirs.push(dir);
    const fake = fakeYtDlp(dir);
    const ringCacheDir = join(dir, 'ring');
    const config = testConfig({ ytDlpPath: fake.bin, callRingUrl: url, ringCacheDir });
    return { dir, fake, ringCacheDir, config };
  };

  it('uses the built-in ring (and warns) until the song is downloaded, then the cached song', async () => {
    const { config, fake } = setup();
    const { log, warnings } = quietLog();
    const ring = new RingTone(config, log);
    expect(ring.audioUrl()).toBe(FALLBACK_RING_URL);
    expect(warnings.some((w) => w.includes('built-in ring'))).toBe(true);
    const file = await ring.ensure();
    expect(file?.mime).toBe('audio/webm');
    expect(ring.audioUrl()).toMatch(/^\/api\/media\/ring\?v=[0-9a-f]{16}$/);
    expect(fake.calls()).toHaveLength(1);
    expect(fake.calls()[0]).toContain('--use-extractors default,-generic');
  });

  it('downloads only once when many calls arrive at the same time', async () => {
    const { config, fake } = setup();
    const ring = new RingTone(config, quietLog().log);
    const urls = Array.from({ length: 5 }, () => ring.audioUrl());
    expect(new Set(urls)).toEqual(new Set([FALLBACK_RING_URL]));
    const files = await Promise.all(Array.from({ length: 5 }, () => ring.ensure()));
    expect(new Set(files.map((f) => f?.path)).size).toBe(1);
    expect(fake.calls()).toHaveLength(1);
  });

  it('reuses the song already on disk after a restart, without yt-dlp', async () => {
    const { config, fake } = setup();
    await new RingTone(config, quietLog().log).ensure();
    const again = new RingTone(config, quietLog().log);
    expect(await again.ensure()).not.toBeNull();
    expect(fake.calls()).toHaveLength(1);
  });

  it('downloads again when CALL_RING_URL changes and drops the old song', async () => {
    const { config, fake, ringCacheDir } = setup();
    await new RingTone(config, quietLog().log).ensure();
    const other = new RingTone({ ...config, callRingUrl: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' }, quietLog().log);
    const a = new RingTone(config, quietLog().log);
    expect(other.audioUrl()).toBe(FALLBACK_RING_URL);
    await other.ensure();
    expect(fake.calls()).toHaveLength(2);
    expect(readdirSync(ringCacheDir)).toHaveLength(1);
    expect(await a.ensure()).not.toBeNull(); // the old URL would need its own download again
    expect(other.audioUrl()).not.toBe(a.audioUrl());
  });

  it('keeps the built-in ring when the download fails, and does not retry on every call', async () => {
    let now = 1_000_000;
    const { config, fake } = setup('https://www.youtube.com/watch?v=fail0000000');
    const { log, warnings } = quietLog();
    const ring = new RingTone(config, log, () => now);
    expect(await ring.ensure()).toBeNull();
    expect(warnings.some((w) => w.includes('could not download'))).toBe(true);
    expect(ring.audioUrl()).toBe(FALLBACK_RING_URL);
    expect(await ring.ensure()).toBeNull();
    expect(fake.calls()).toHaveLength(1);
    now += RING_RETRY_AFTER_MS + 1;
    await ring.ensure();
    expect(fake.calls()).toHaveLength(2);
  });

  it('only uses the built-in ring when no song is configured', async () => {
    const { config, fake } = setup(null);
    const ring = new RingTone(config, quietLog().log);
    expect(ring.audioUrl()).toBe(FALLBACK_RING_URL);
    expect(await ring.ensure()).toBeNull();
    expect(fake.calls()).toHaveLength(0);
  });

  it('reads CALL_RING_URL and keeps the song next to the database', () => {
    const env = { JWT_SECRET: 'x'.repeat(20), SERVER_INVITE_CODE: 'a', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's', DB_PATH: '/data/discord2.db' };
    expect(loadConfig(env)).toMatchObject({ callRingUrl: DEFAULT_CALL_RING_URL, ringCacheDir: '/data/ring' });
    expect(loadConfig({ ...env, CALL_RING_URL: '' }).callRingUrl).toBeNull();
    expect(loadConfig({ ...env, CALL_RING_URL: SONG, RING_CACHE_DIR: '/x' })).toMatchObject({ callRingUrl: SONG, ringCacheDir: '/x' });
  });

  it('serves the cached song at /api/media/ring, redirecting to the built-in ring until then', async () => {
    const { config, fake } = setup();
    const app = buildApp(config, ':memory:');
    apps.push(app);
    await app.ready();
    const cookie = await registerAndGetCookie(app, 'ana');
    expect((await app.inject({ method: 'GET', url: '/api/media/ring' })).statusCode).toBe(401);

    const first = await app.inject({ method: 'GET', url: '/api/media/ring', headers: { cookie } });
    expect(first.statusCode).toBe(302);
    expect(first.headers.location).toBe(FALLBACK_RING_URL);

    let res = first;
    for (let i = 0; i < 40 && res.statusCode !== 200; i++) {
      await new Promise((r) => setTimeout(r, 50));
      res = await app.inject({ method: 'GET', url: '/api/media/ring', headers: { cookie } });
    }
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/webm');
    expect(res.body).toBe('OggS-cancion');
    const part = await app.inject({ method: 'GET', url: '/api/media/ring', headers: { cookie, range: 'bytes=0-3' } });
    expect(part.statusCode).toBe(206);
    expect(part.body).toBe('OggS');
    expect(fake.calls()).toHaveLength(1);
  });
});
