import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dnsResolver, isPublicIp, isSafeServerFetchUrl } from '../src/urls.js';
import { fetchMediaTitle } from '../src/mediaTitle.js';
import { runYtDlp, YTDLP_MAX_QUEUE } from '../src/ytdlp.js';
import { createLimiter } from '../src/limiter.js';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';
import { createFakeYtDlp } from './fakeYtDlp.js';

/** Simulated DNS: host → addresses (missing host = NXDOMAIN). */
function fakeDns(table: Record<string, string[]>) {
  return vi.spyOn(dnsResolver, 'lookup').mockImplementation(async (host: string) => {
    const hit = table[host];
    if (!hit) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return hit;
  });
}

describe('server-side fetch filter (SSRF)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('classifies IPs', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '172.20.0.5', '192.168.1.1', '169.254.169.254', '100.64.1.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:a00:1', '64:ff9b::a00:1', '2002:a00:1::1']) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    for (const ip of ['8.8.8.8', '142.250.1.1', '2607:f8b0:4004::200e']) expect(isPublicIp(ip), ip).toBe(true);
  });

  it('refuses names that resolve to private addresses, partly or fully, and names that do not resolve', async () => {
    const lookup = fakeDns({
      'interno.ejemplo.com': ['10.0.0.5'],
      'mixto.ejemplo.com': ['93.184.216.34', '127.0.0.1'],
      'v6.ejemplo.com': ['::ffff:192.168.0.10'],
      'publico.ejemplo.com': ['93.184.216.34', '2606:2800:220:1::1'],
    });
    expect(await isSafeServerFetchUrl(new URL('https://interno.ejemplo.com/x'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('https://mixto.ejemplo.com/x'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('https://v6.ejemplo.com/x'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('https://no-existe.ejemplo.com/x'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('https://publico.ejemplo.com/x'))).toBe(true);
    // Literals and single-label names never reach DNS.
    expect(await isSafeServerFetchUrl(new URL('http://127.0.0.1:3000/'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('http://backend:3000/'))).toBe(false);
    expect(await isSafeServerFetchUrl(new URL('http://[::1]/'))).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(5);
  });

  it('does not resolve well-known media hosts', async () => {
    const lookup = fakeDns({});
    expect(await isSafeServerFetchUrl(new URL('https://www.youtube.com/watch?v=abc'))).toBe(true);
    expect(await isSafeServerFetchUrl(new URL('https://soundcloud.com/a/b'))).toBe(true);
    expect(await isSafeServerFetchUrl(new URL('https://youtube.com.evil.example/x'))).toBe(false);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('playlist title lookup never hands a private destination to yt-dlp, and disables the generic extractor', async () => {
    const fake = createFakeYtDlp();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
      fakeDns({ 'rebind.ejemplo.com': ['192.168.1.1'], 'musica.ejemplo.com': ['93.184.216.34'] });
      const cfg = testConfig({ ytDlpPath: fake.bin });
      expect(await fetchMediaTitle(cfg, new URL('https://rebind.ejemplo.com/cancion'))).toBeNull();
      expect(await fetchMediaTitle(cfg, new URL('http://10.0.0.1/cancion'))).toBeNull();
      expect(await fetchMediaTitle(cfg, new URL('http://gluetun:8000/v1/openvpn/status'))).toBeNull();
      expect(existsSync(fake.callsFile)).toBe(false);

      await fetchMediaTitle(cfg, new URL('https://musica.ejemplo.com/cancion'));
      const calls = readFileSync(fake.callsFile, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('--use-extractors default,-generic');
      expect(calls[0]).toContain('https://musica.ejemplo.com/cancion');
    } finally {
      vi.unstubAllGlobals();
      rmSync(fake.dir, { recursive: true, force: true });
    }
  });

  it('audio relay refuses hosts that resolve to private addresses', async () => {
    fakeDns({ 'interno.ejemplo.com': ['172.17.0.1'] });
    const { app } = await buildRestApp(testConfig({ audioProxyEnabled: true }));
    try {
      const cookie = await registerAndGetCookie(app, 'ana');
      const res = await app.inject({
        method: 'GET',
        url: `/api/media/audio-proxy?url=${encodeURIComponent('https://interno.ejemplo.com/a.mp3')}`,
        headers: { cookie },
      });
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('yt-dlp concurrency', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('runs at most ytDlpMaxConcurrent processes at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-ytdlp-conc-'));
    dirs.push(dir);
    const log = join(dir, 'log').split('\\').join('/');
    const bin = join(dir, 'yt-dlp');
    writeFileSync(bin, `#!/bin/bash\necho start >> "${log}"\nsleep 0.15\necho end >> "${log}"\necho ok\n`);
    chmodSync(bin, 0o755);
    const cfg = testConfig({ ytDlpPath: bin, ytDlpMaxConcurrent: 2 });

    const results = await Promise.all(Array.from({ length: 6 }, () => runYtDlp(cfg, ['x'], { timeoutMs: 5000, maxBytes: 1024 })));
    expect(results.every((r) => r?.trim() === 'ok')).toBe(true);

    let running = 0;
    let peak = 0;
    for (const line of readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')) {
      running += line === 'start' ? 1 : -1;
      peak = Math.max(peak, running);
    }
    expect(peak).toBe(2);
  });

  it('refuses calls beyond the waiting queue instead of piling up processes', async () => {
    const limiter = createLimiter(1, 2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const running = limiter.run(() => gate);
    const queued = [limiter.tryRun(async () => 'a', 'full'), limiter.tryRun(async () => 'b', 'full')];
    expect(await limiter.tryRun(async () => 'c', 'full')).toBe('full');
    release();
    await running;
    expect(await Promise.all(queued)).toEqual(['a', 'b']);
    expect(YTDLP_MAX_QUEUE).toBeGreaterThan(0);
  });
});
