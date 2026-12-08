import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';
import { createFakeYtDlp, type FakeYtDlp } from './fakeYtDlp.js';
import { canonicalPlaylistUrl, clearImportCache, parseYouTubePlaylist } from '../src/playlistImport.js';

const LIST = 'https://www.youtube.com/playlist?list=PLabcdefghijk123';
const flat = {
  title: 'Mi lista',
  uploader: 'Ana',
  entries: [
    { id: 'aaaaaaaaaaa', title: 'Uno', channel: 'Canal A', duration: 61.4, thumbnails: [{ url: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hq.jpg' }] },
    { id: 'bbbbbbbbbbb', title: '[Private video]' },
    { id: 'ccccccccccc', title: 'Tres', uploader: 'Canal C' },
    { id: 'no-valido', title: 'Id corto' },
    { id: 'ddddddddddd', title: '' },
  ],
};

describe('parseYouTubePlaylist', () => {
  it('keeps playable tracks with canonical urls, rounded durations and thumbnails', () => {
    const p = parseYouTubePlaylist(JSON.stringify(flat), LIST)!;
    expect(p.title).toBe('Mi lista');
    expect(p.channel).toBe('Ana');
    expect(p.tracks).toEqual([
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno', channel: 'Canal A', durationSec: 61, thumbnail: 'https://i.ytimg.com/vi/aaaaaaaaaaa/hq.jpg' },
      { url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Tres', channel: 'Canal C', durationSec: null, thumbnail: 'https://i.ytimg.com/vi/ccccccccccc/mqdefault.jpg' },
    ]);
  });

  it('caps the import at 1000 tracks and rejects invalid json', () => {
    const many = { entries: Array.from({ length: 1200 }, (_, i) => ({ id: String(i).padStart(11, 'x'), title: `t${i}` })) };
    expect(parseYouTubePlaylist(JSON.stringify(many), LIST)!.tracks).toHaveLength(1000);
    expect(parseYouTubePlaylist('no json', LIST)).toBeNull();
    expect(parseYouTubePlaylist('{"title":"x"}', LIST)).toBeNull();
  });
});

describe('canonicalPlaylistUrl', () => {
  it('rebuilds the url from the list id and refuses anything else', () => {
    expect(canonicalPlaylistUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijk123&foo=bar')).toBe(LIST);
    expect(canonicalPlaylistUrl('https://example.com/playlist?list=PLabcdefghijk123')).toBeNull();
    expect(canonicalPlaylistUrl('file:///etc/passwd')).toBeNull();
    expect(canonicalPlaylistUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ')).toBeNull();
  });
});

describe('GET /api/media/playlist-info', () => {
  let fake: FakeYtDlp;
  let app: FastifyInstance;
  let cookie: string;

  beforeEach(async () => {
    clearImportCache();
    fake = createFakeYtDlp();
    ({ app } = await buildRestApp(testConfig({ ytDlpPath: fake.bin })));
    cookie = await registerAndGetCookie(app, 'ana');
  });
  afterEach(async () => {
    await app.close();
  });
  const info = (url: string, withCookie = true) =>
    app.inject({ method: 'GET', url: `/api/media/playlist-info?url=${encodeURIComponent(url)}`, headers: withCookie ? { cookie } : {} });

  it('requires authentication and a YouTube playlist url', async () => {
    expect((await info(LIST, false)).statusCode).toBe(401);
    expect((await info('https://example.com/playlist?list=PLabcdefghijk123')).statusCode).toBe(400);
    expect((await info('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).statusCode).toBe(400);
  });

  it('returns the imported tracks, calling yt-dlp with --flat-playlist and the 1000 limit, and caches the result', async () => {
    fake.setJson(flat);
    const res = await info('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijk123');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.title).toBe('Mi lista');
    expect(body.tracks).toHaveLength(2);
    const calls = readFileSync(fake.callsFile, 'utf8').trim().split('\n');
    expect(calls[0]).toContain('--flat-playlist');
    expect(calls[0]).toContain('--playlist-end 1000');
    expect(calls[0]).toContain(LIST);
    await info(LIST);
    expect(readFileSync(fake.callsFile, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('answers 502 when yt-dlp fails and 422 when nothing is playable', async () => {
    expect((await info(LIST)).statusCode).toBe(502);
    fake.setJson({ title: 'vacía', entries: [{ id: 'bbbbbbbbbbb', title: '[Deleted video]' }] });
    expect((await info(LIST)).statusCode).toBe(422);
  });
});
