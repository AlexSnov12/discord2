import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';
import { createFakeYtDlp, type FakeYtDlp } from './fakeYtDlp.js';
import { parseRange } from '../src/routes/media.js';
import { extractYouTubePlaylistId, isTikTokUrl } from '../src/urls.js';

const TIKTOK = 'https://www.tiktok.com/@alguien/video/7234567890123456789';

describe('parseRange', () => {
  it('handles open, closed and suffix ranges and rejects invalid ones', () => {
    expect(parseRange('bytes=0-9', 20)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=10-', 20)).toEqual({ start: 10, end: 19 });
    expect(parseRange('bytes=-5', 20)).toEqual({ start: 15, end: 19 });
    expect(parseRange('bytes=5-999', 20)).toEqual({ start: 5, end: 19 });
    expect(parseRange('bytes=30-40', 20)).toBeNull();
    expect(parseRange('bytes=9-2', 20)).toBeNull();
    expect(parseRange('items=0-1', 20)).toBeNull();
  });
});

describe('URL helpers', () => {
  it('only accepts TikTok hosts and non-mix playlist ids', () => {
    expect(isTikTokUrl(new URL('https://vm.tiktok.com/ZMabc/'))).toBe(true);
    expect(isTikTokUrl(new URL('https://tiktok.com.evil.example/x'))).toBe(false);
    expect(isTikTokUrl(new URL('https://evil.example/tiktok.com'))).toBe(false);
    expect(extractYouTubePlaylistId(new URL('https://youtube.com/playlist?list=PLabcdefghijk123'))).toBe('PLabcdefghijk123');
    expect(extractYouTubePlaylistId(new URL('https://youtube.com/watch?v=dQw4w9WgXcQ&list=RDabcdefghijk'))).toBeNull();
  });
});

describe('GET /api/media/video-proxy', () => {
  let fake: FakeYtDlp;
  let app: FastifyInstance;
  let cookie: string;

  beforeEach(async () => {
    fake = createFakeYtDlp();
    ({ app } = await buildRestApp(testConfig({ ytDlpPath: fake.bin, videoCacheDir: fake.cacheDir })));
    cookie = await registerAndGetCookie(app, 'ana');
  });
  afterEach(async () => {
    await app.close();
  });

  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/api/media/video-proxy?url=${encodeURIComponent(url)}`, headers: { cookie, ...headers } });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/media/video-proxy?url=${encodeURIComponent(TIKTOK)}` });
    expect(res.statusCode).toBe(401);
  });

  it('refuses non-TikTok, non-http and internal URLs without running yt-dlp', async () => {
    for (const url of [
      'https://example.com/video.mp4',
      'file:///etc/passwd',
      'http://127.0.0.1:3000/api/auth/me',
      'http://backend:3000/x',
      'https://tiktok.com.evil.example/@a/video/1',
    ]) {
      expect((await get(url)).statusCode).toBe(400);
    }
    expect(existsSync(fake.callsFile)).toBe(false);
  });

  it('downloads once, serves the cached file and supports Range requests', async () => {
    const full = await get(TIKTOK);
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('video/mp4');
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.body).toBe('0123456789abcdefghij');

    const part = await get(TIKTOK, { range: 'bytes=5-9' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 5-9/20');
    expect(part.body).toBe('56789');

    expect((await get(TIKTOK, { range: 'bytes=500-' })).statusCode).toBe(416);
    // Cached: yt-dlp ran a single time for three requests.
    expect(readFileSync(fake.callsFile, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('answers 502 when yt-dlp cannot resolve the video', async () => {
    const res = await get('https://www.tiktok.com/@alguien/video/fail');
    expect(res.statusCode).toBe(502);
  });
});
