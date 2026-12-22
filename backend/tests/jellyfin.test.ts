import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { MAX_HLS_AUDIO_BITRATE, ViewerBudget, capHlsQuery, rewriteM3u8, safeHlsPath, stripKeyParams } from '../src/jellyfin.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const KEY = 'clave-super-secreta-0123456789';
const MOVIE = 'a'.repeat(32);
const VIEW = 'b'.repeat(32);
const SOURCE = 'c'.repeat(32);
const FOLDER = 'd'.repeat(32);
const SERIES = 'e'.repeat(32);
const FILE = Buffer.from('0123456789abcdefghij');

interface FakeJellyfin {
  url: string;
  server: Server;
  requests: Array<{ method: string; url: string; auth: string; range?: string; body?: unknown }>;
  /** Next PlaybackInfo answer: direct play or HLS. */
  mode: 'direct' | 'hls';
}

async function startFakeJellyfin(): Promise<FakeJellyfin> {
  const fake: FakeJellyfin = { url: '', server: null as unknown as Server, requests: [], mode: 'direct' };
  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => resolve(data));
    });
  fake.server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const url = new URL(req.url ?? '/', 'http://x');
    const auth = String(req.headers.authorization ?? '');
    fake.requests.push({
      method: req.method ?? 'GET',
      url: req.url ?? '',
      auth,
      range: req.headers.range,
      body: raw ? JSON.parse(raw) : undefined,
    });
    const json = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/System/Info/Public') return json({ ServerName: 'Casa', Version: '10.11.0' });
    if (!auth.includes(`Token="${KEY}"`)) {
      res.writeHead(401);
      return res.end();
    }
    const p = url.pathname.toLowerCase();
    if (p === '/users') return json([{ Name: 'alex', Id: 'u1', Policy: { IsAdministrator: true } }]);
    if (p === '/userviews') return json({ Items: [{ Id: VIEW, Name: 'Películas', Type: 'CollectionFolder', IsFolder: true, CollectionType: 'movies' }] });
    if (p === '/items' && url.searchParams.get('parentId') === SERIES && url.searchParams.get('recursive') === 'true') {
      return json({
        Items: [1, 2, 3].map((n) => ({
          Id: String(n).repeat(32),
          Name: `Ep ${n}`,
          Type: 'Episode',
          IsFolder: false,
          SeriesName: 'Serie',
          ParentIndexNumber: 1,
          IndexNumber: n,
          RunTimeTicks: 30 * 10_000_000,
        })),
      });
    }
    if (p === '/items' && url.searchParams.get('parentId') === FOLDER) return json({ Items: [] });
    if (p === `/items/${SERIES}`) return json({ Id: SERIES, Name: 'Serie', Type: 'Series', IsFolder: true });
    if (p === '/items') {
      return json({
        Items: [{ Id: MOVIE, Name: 'Peli', Type: 'Movie', IsFolder: false, MediaType: 'Video', RunTimeTicks: 60 * 10_000_000, ImageTags: { Primary: 't' } }],
        TotalRecordCount: 1,
      });
    }
    if (p === `/items/${MOVIE}`) {
      return json({ Id: MOVIE, Name: 'Peli', Type: 'Movie', IsFolder: false, MediaType: 'Video', RunTimeTicks: 60 * 10_000_000 });
    }
    if (p === `/items/${FOLDER}`) return json({ Id: FOLDER, Name: 'Carpeta', Type: 'Folder', IsFolder: true });
    if (p === `/items/${MOVIE}/playbackinfo`) {
      return json({
        PlaySessionId: 'sesion1',
        MediaSources: [
          {
            Id: SOURCE,
            Bitrate: 3_000_000,
            RunTimeTicks: 60 * 10_000_000,
            SupportsDirectPlay: fake.mode === 'direct',
            SupportsDirectStream: fake.mode === 'direct',
            DefaultAudioStreamIndex: 1,
            TranscodingUrl: `/videos/${MOVIE}/master.m3u8?DeviceId=x&MediaSourceId=${SOURCE}&PlaySessionId=sesion1&api_key=${KEY}`,
            MediaStreams: [
              { Type: 'Video', Index: 0 },
              { Type: 'Audio', Index: 1, DisplayTitle: 'Español AAC', Language: 'spa' },
              { Type: 'Subtitle', Index: 2, DisplayTitle: 'Español', IsTextSubtitleStream: true },
              { Type: 'Subtitle', Index: 3, DisplayTitle: 'PGS', IsTextSubtitleStream: false },
            ],
          },
        ],
      });
    }
    if (p === `/videos/${MOVIE}/master.m3u8`) {
      res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
      return res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmain.m3u8?PlaySessionId=sesion1&ApiKey=${KEY}\n`);
    }
    if (p === `/videos/${MOVIE}/hls1/main/0.ts`) {
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      return res.end('segmento');
    }
    if (p === `/videos/${MOVIE}/stream`) {
      const m = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : FILE.length - 1;
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${FILE.length}`,
          'content-length': end - start + 1,
        });
        return res.end(FILE.subarray(start, end + 1));
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': FILE.length });
      return res.end(FILE);
    }
    if (p === `/videos/${MOVIE}/${SOURCE}/subtitles/2/0/stream.vtt`) {
      res.writeHead(200, { 'content-type': 'text/vtt' });
      return res.end('WEBVTT\n');
    }
    if (p === '/videos/activeencodings' && req.method === 'DELETE') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
  return fake;
}

describe('jellyfin helpers', () => {
  it('strips every key-carrying parameter', () => {
    expect(stripKeyParams(`main.m3u8?a=1&api_key=${KEY}&ApiKey=${KEY}&b=2`)).toBe('main.m3u8?a=1&b=2');
    expect(stripKeyParams('x.ts?api_key=1')).toBe('x.ts');
    expect(stripKeyParams('x.ts')).toBe('x.ts');
  });

  it('rewrites playlists: relative stays relative, absolute is re-rooted, URI attributes too', () => {
    const out = rewriteM3u8(
      [
        '#EXTM3U',
        `#EXT-X-MAP:URI="hls1/main/-1.mp4?api_key=${KEY}"`,
        `hls1/main/0.ts?runtimeTicks=0&api_key=${KEY}`,
        `/videos/${MOVIE}/hls1/main/1.ts?ApiKey=${KEY}`,
        `http://192.168.1.50:8096/videos/${MOVIE}/hls1/main/2.ts?api_key=${KEY}`,
      ].join('\n'),
    );
    expect(out).not.toContain(KEY);
    expect(out).toContain('#EXT-X-MAP:URI="hls1/main/-1.mp4"');
    expect(out).toContain('hls1/main/0.ts?runtimeTicks=0');
    expect(out).toContain(`/api/jellyfin/hls/videos/${MOVIE}/hls1/main/1.ts`);
    expect(out).toContain(`/api/jellyfin/hls/videos/${MOVIE}/hls1/main/2.ts`);
    expect(out).not.toContain('192.168.1.50');
  });

  it('only proxies HLS files under /videos/<id>/', () => {
    expect(safeHlsPath(`videos/${MOVIE}/master.m3u8`)).toBe(`/videos/${MOVIE}/master.m3u8`);
    expect(safeHlsPath(`Videos/${MOVIE}/hls1/main/0.ts`)).toBe(`/videos/${MOVIE}/hls1/main/0.ts`);
    expect(safeHlsPath(`videos/${MOVIE}/../../Users`)).toBeNull();
    expect(safeHlsPath(`videos/${MOVIE}/hls1/../x.ts`)).toBeNull();
    expect(safeHlsPath('videos/nope/master.m3u8')).toBeNull();
    expect(safeHlsPath(`Users/${MOVIE}/x.m3u8`)).toBeNull();
    expect(safeHlsPath(`videos/${MOVIE}/stream.mkv`)).toBeNull();
  });
});

describe('jellyfin bitrate cap', () => {
  it('clamps bitrate parameters in any case and drops static', () => {
    const q = new URLSearchParams(capHlsQuery('?videobitrate=40000000&VideoBitrate=1&MaxStreamingBitrate=90000000&AudioBitrate=999999&Static=true&a=1', 3_000_000));
    expect(q.getAll('videobitrate')).toEqual(['3000000']);
    expect(q.has('VideoBitrate')).toBe(false);
    expect(q.get('MaxStreamingBitrate')).toBe('3000000');
    expect(q.get('AudioBitrate')).toBe(String(MAX_HLS_AUDIO_BITRATE));
    expect(q.has('Static')).toBe(false);
    expect(q.get('a')).toBe('1');
  });

  it('leaves values under the cap untouched and adds a missing VideoBitrate', () => {
    expect(capHlsQuery('PlaySessionId=s&VideoBitrate=2808000&AudioBitrate=192000', 3_000_000)).toBe(
      'PlaySessionId=s&VideoBitrate=2808000&AudioBitrate=192000',
    );
    expect(capHlsQuery('PlaySessionId=s', 3_000_000)).toBe('PlaySessionId=s&VideoBitrate=3000000');
    expect(new URLSearchParams(capHlsQuery('VideoBitrate=abc', 3_000_000)).get('VideoBitrate')).toBe('3000000');
  });

  it('splits the total among active viewers, within the per-viewer limits', () => {
    let now = 0;
    const budget = new ViewerBudget(4_000_000, 8_000_000, 45_000, () => now);
    expect(budget.capFor(1)).toBe(4_000_000);
    expect(budget.capFor(2)).toBe(4_000_000);
    expect(budget.capFor(3)).toBe(2_666_666);
    for (let id = 4; id <= 20; id++) budget.touch(id);
    expect(budget.capFor(1)).toBe(1_000_000); // floor
    now = 60_000; // everyone else stopped watching
    expect(budget.capFor(1)).toBe(4_000_000);
  });
});

describe('jellyfin routes', () => {
  let fake: FakeJellyfin;
  let app: FastifyInstance;
  let cookie: string;

  beforeEach(async () => {
    fake = await startFakeJellyfin();
    app = buildApp(testConfig({ jellyfinUrl: fake.url, jellyfinApiKey: KEY, allowedOrigins: [] }), ':memory:');
    await app.ready();
    cookie = await registerAndGetCookie(app, 'ana');
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  });

  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { cookie, ...headers } });

  it('requires a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jellyfin/views' });
    expect(res.statusCode).toBe(401);
  });

  it('reports status without leaking the URL or the key', async () => {
    const res = await get('/api/jellyfin/status');
    expect(res.json()).toMatchObject({ configured: true, reachable: true, serverName: 'Casa' });
    expect(res.body).not.toContain(KEY);
    expect(res.body).not.toContain(fake.url);
  });

  it('browses views and items, sending the key only in the header', async () => {
    const views = await get('/api/jellyfin/views');
    expect(views.json().items[0]).toMatchObject({ id: VIEW, name: 'Películas', collectionType: 'movies' });
    const items = await get(`/api/jellyfin/items?parentId=${VIEW}`);
    expect(items.json()).toMatchObject({ total: 1, items: [{ id: MOVIE, playable: true, runtimeSec: 60, hasImage: true }] });
    const itemsReq = fake.requests.find((r) => r.url.startsWith('/Items?'))!;
    expect(itemsReq.url).toContain(`parentId=${VIEW}`);
    expect(itemsReq.url).not.toContain(KEY);
    expect(itemsReq.auth).toContain(`Token="${KEY}"`);
    expect((await get('/api/jellyfin/items?parentId=../Users')).statusCode).toBe(400);
  });

  it('gives a direct, seekable stream when the codecs fit', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/jellyfin/playback', headers: { cookie }, payload: { itemId: MOVIE } });
    const body = res.json();
    expect(body).toMatchObject({ kind: 'direct', playSessionId: 'sesion1', mediaSourceId: SOURCE, runtimeSec: 60, bitrateBps: 3_000_000 });
    expect(body.audioTracks).toEqual([{ index: 1, label: 'Español AAC', language: 'spa', isDefault: true }]);
    expect(body.subtitles[0].url).toBe(`/api/jellyfin/subtitles/${MOVIE}/${SOURCE}/2.vtt`);
    expect(body.subtitles[1].url).toBeNull();
    expect(res.body).not.toContain(KEY);
    const info = fake.requests.find((r) => r.url.includes('PlaybackInfo'))!;
    expect(info.auth).toMatch(/DeviceId="discord2-u\d+"/);

    const media = await get(body.url, { range: 'bytes=5-9' });
    expect(media.statusCode).toBe(206);
    expect(media.headers['content-range']).toBe(`bytes 5-9/${FILE.length}`);
    expect(media.body).toBe('56789');
    expect(fake.requests.at(-1)!.url).toContain('static=true');

    const vtt = await get(body.subtitles[0].url);
    expect(vtt.body).toBe('WEBVTT\n');
  });

  it('proxies an HLS transcode and removes the key from every playlist', async () => {
    fake.mode = 'hls';
    const res = await app.inject({ method: 'POST', url: '/api/jellyfin/playback', headers: { cookie }, payload: { itemId: MOVIE } });
    const body = res.json();
    expect(body.kind).toBe('hls');
    expect(body.url.startsWith(`/api/jellyfin/hls/videos/${MOVIE}/master.m3u8?`)).toBe(true);
    expect(body.url).not.toContain(KEY);

    const master = await get(body.url);
    expect(master.statusCode).toBe(200);
    expect(master.body).toContain('main.m3u8?PlaySessionId=sesion1');
    expect(master.body).not.toContain(KEY);

    // A key smuggled in by the browser is dropped before reaching Jellyfin.
    const seg = await get(`/api/jellyfin/hls/videos/${MOVIE}/hls1/main/0.ts?api_key=otra`);
    expect(seg.body).toBe('segmento');
    expect(fake.requests.at(-1)!.url).not.toContain('api_key');
    expect((await get(`/api/jellyfin/hls/videos/${MOVIE}/..%2F..%2FUsers`)).statusCode).toBe(400);
  });

  it('does not let the browser raise its bitrate through the HLS query', async () => {
    fake.mode = 'hls';
    const res = await app.inject({ method: 'POST', url: '/api/jellyfin/playback', headers: { cookie }, payload: { itemId: MOVIE } });
    expect(res.json().maxBitrate).toBe(4_000_000);
    const info = fake.requests.find((r) => r.url.includes('PlaybackInfo'))!;
    expect((info.body as { MaxStreamingBitrate: number }).MaxStreamingBitrate).toBe(4_000_000);

    await get(`/api/jellyfin/hls/videos/${MOVIE}/hls1/main/0.ts?PlaySessionId=sesion1&VideoBitrate=40000000&maxstreamingbitrate=40000000`);
    const q = new URL(fake.requests.at(-1)!.url, 'http://x').searchParams;
    expect(q.get('VideoBitrate')).toBe('4000000');
    expect(q.get('maxstreamingbitrate')).toBe('4000000');

    // The original file through the HLS route: `static` is dropped.
    await get(`/api/jellyfin/hls/videos/${MOVIE}/stream.mp4?static=true`);
    expect(fake.requests.at(-1)!.url).not.toMatch(/static/i);
  });

  it('serves the original file only when /playback offered direct play', async () => {
    const denied = await get(`/api/jellyfin/direct/${MOVIE}?mediaSourceId=${SOURCE}`);
    expect(denied.statusCode).toBe(403);
    await app.inject({ method: 'POST', url: '/api/jellyfin/playback', headers: { cookie }, payload: { itemId: MOVIE } });
    expect((await get(`/api/jellyfin/direct/${MOVIE}?mediaSourceId=${SOURCE}`)).statusCode).toBe(200);
  });

  it('gives each viewer a smaller share when several watch at once', async () => {
    const cookies = [cookie, await registerAndGetCookie(app, 'beto'), await registerAndGetCookie(app, 'cata')];
    const caps: number[] = [];
    for (const c of cookies) {
      const res = await app.inject({ method: 'POST', url: '/api/jellyfin/playback', headers: { cookie: c }, payload: { itemId: MOVIE } });
      caps.push(res.json().maxBitrate);
    }
    expect(caps).toEqual([4_000_000, 4_000_000, 2_666_666]);
  });

  it('selects a title for the group only when it is playable', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/jellyfin/watch', headers: { cookie }, payload: { itemId: FOLDER } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/jellyfin/watch', headers: { cookie }, payload: { itemId: MOVIE } });
    expect(ok.statusCode).toBe(200);
    expect(app.hub.getJellyfinState()).toMatchObject({ item: { id: MOVIE, name: 'Peli', runtimeSec: 60 }, isPlaying: true, positionSec: 0, startedBy: 'ana' });
  });

  it('answers 502 when Jellyfin is down', async () => {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    fake.server = createServer();
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
    const app2 = buildApp(testConfig({ jellyfinUrl: 'http://127.0.0.1:1', jellyfinApiKey: KEY }), ':memory:');
    await app2.ready();
    const c = await registerAndGetCookie(app2, 'beto');
    const res = await app2.inject({ method: 'GET', url: '/api/jellyfin/views', headers: { cookie: c } });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toBe('JELLYFIN_UNREACHABLE');
    const status = await app2.inject({ method: 'GET', url: '/api/jellyfin/status', headers: { cookie: c } });
    expect(status.json()).toMatchObject({ configured: true, reachable: false });
    await app2.close();
  });
});

describe('jellyfin queue route', () => {
  let fake: FakeJellyfin;
  let app: FastifyInstance;
  let cookie: string;

  beforeEach(async () => {
    fake = await startFakeJellyfin();
    app = buildApp(testConfig({ jellyfinUrl: fake.url, jellyfinApiKey: KEY, allowedOrigins: [] }), ':memory:');
    await app.ready();
    cookie = await registerAndGetCookie(app, 'ana');
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  });

  const queue = (itemId: string) => app.inject({ method: 'POST', url: '/api/jellyfin/queue', headers: { cookie }, payload: { itemId } });

  it('starts the first queued title when nothing is on, then queues the rest', async () => {
    expect((await queue(MOVIE)).json()).toMatchObject({ added: 1 });
    expect(app.hub.getJellyfinState()).toMatchObject({ item: { id: MOVIE }, isPlaying: true, queue: [] });
    const res = await queue(SERIES);
    expect(res.json()).toMatchObject({ added: 3, requested: 3 });
    const state = app.hub.getJellyfinState();
    expect(state.queue.map((q) => q.name)).toEqual(['Ep 1', 'Ep 2', 'Ep 3']);
    expect(state.queue[0]).toMatchObject({ addedBy: 'ana', seriesName: 'Serie' });
  });

  it('rejects ids that point at nothing playable', async () => {
    expect((await queue(FOLDER)).statusCode).toBe(400);
    expect((await queue('../x')).statusCode).toBe(400);
  });
});

describe('jellyfin state survives a backend restart', () => {
  it('comes back paused at the saved position with its queue', async () => {
    const fake = await startFakeJellyfin();
    const dir = mkdtempSync(join(tmpdir(), 'd2-cine-'));
    const dbPath = join(dir, 'd2.db');
    const config = testConfig({ jellyfinUrl: fake.url, jellyfinApiKey: KEY, allowedOrigins: [] });
    try {
      const app = buildApp(config, dbPath);
      await app.ready();
      const cookie = await registerAndGetCookie(app, 'ana');
      await app.inject({ method: 'POST', url: '/api/jellyfin/watch', headers: { cookie }, payload: { itemId: MOVIE } });
      await app.inject({ method: 'POST', url: '/api/jellyfin/queue', headers: { cookie }, payload: { itemId: SERIES } });
      expect(app.hub.getJellyfinState()).toMatchObject({ isPlaying: true, queue: [{}, {}, {}] });
      await app.close();

      const again = buildApp(config, dbPath);
      await again.ready();
      const state = again.hub.getJellyfinState();
      expect(state).toMatchObject({ item: { id: MOVIE }, isPlaying: false, startedBy: 'ana' });
      expect(state.positionSec).toBeGreaterThanOrEqual(0);
      expect(state.positionSec).toBeLessThan(5);
      expect(state.queue.map((q) => q.name)).toEqual(['Ep 1', 'Ep 2', 'Ep 3']);
      await again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });
});

describe('jellyfin disabled', () => {
  it('says so instead of failing', async () => {
    const app = buildApp(testConfig(), ':memory:');
    await app.ready();
    const cookie = await registerAndGetCookie(app, 'ana');
    const status = await app.inject({ method: 'GET', url: '/api/jellyfin/status', headers: { cookie } });
    expect(status.json()).toEqual({ configured: false, reachable: false });
    const views = await app.inject({ method: 'GET', url: '/api/jellyfin/views', headers: { cookie } });
    expect(views.statusCode).toBe(503);
    await app.close();
  });
});

describe('jellyfin shared playback over WebSocket', () => {
  it('syncs play/pause/seek/stop for everyone', async () => {
    const fake = await startFakeJellyfin();
    const app = buildApp(testConfig({ jellyfinUrl: fake.url, jellyfinApiKey: KEY, allowedOrigins: [] }), ':memory:');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const cookie = await registerAndGetCookie(app, 'ana');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    const states: Array<Record<string, unknown>> = [];
    const waiters: Array<(s: Record<string, unknown>) => void> = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type !== 'jellyfin:state') return;
      states.push(m.state);
      waiters.shift()?.(m.state);
    });
    const nextState = () => new Promise<Record<string, unknown>>((resolve) => waiters.push(resolve));
    await new Promise((resolve) => ws.once('open', resolve));
    while (states.length === 0) await new Promise((r) => setTimeout(r, 10));
    expect(states[0]).toMatchObject({ item: null, isPlaying: false });

    let s = nextState();
    await app.inject({ method: 'POST', url: '/api/jellyfin/watch', headers: { cookie }, payload: { itemId: MOVIE } });
    expect(await s).toMatchObject({ item: { id: MOVIE }, isPlaying: true, positionSec: 0 });

    s = nextState();
    ws.send(JSON.stringify({ type: 'jellyfin:control', action: 'play', positionSec: 10 }));
    expect(await s).toMatchObject({ isPlaying: true, positionSec: 10 });

    s = nextState();
    ws.send(JSON.stringify({ type: 'jellyfin:control', action: 'seek', positionSec: 999 }));
    expect(await s).toMatchObject({ positionSec: 60 }); // clamped to the runtime

    s = nextState();
    ws.send(JSON.stringify({ type: 'jellyfin:control', action: 'pause' }));
    expect((await s).isPlaying).toBe(false);

    s = nextState();
    ws.send(JSON.stringify({ type: 'jellyfin:control', action: 'stop' }));
    expect(await s).toMatchObject({ item: null });

    ws.terminate();
    await app.close();
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
  });
});
