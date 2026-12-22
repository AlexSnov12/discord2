import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/index.js';
import { sniffAudio, sniffImage, webpSize } from '../src/stickerMedia.js';
import { clipRange, createStickerVideoService, parseCrop, probeMedia, runProcess, VideoStickerError } from '../src/stickerVideo.js';
import { probeVideoSize } from '../src/routes/files.js';
import { registerAndGetCookie, testConfig } from './helpers.js';
import { sizedWebp } from './stickerFixtures.js';

const hasFfmpeg =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
if (!hasFfmpeg) {
  console.warn('\n⚠️  ffmpeg/ffprobe no están en esta máquina: se SALTAN las pruebas de conversión real de stickers desde vídeo.\n');
}

/** Each test file gets its own temp root, so we can check that nothing is left behind. */
const root = mkdtempSync(join(tmpdir(), 'd2-video-test-'));
const jobsDir = join(root, 'jobs');
mkdirSync(jobsDir);
const savedTmp = process.env.TMPDIR;
beforeAll(() => {
  process.env.TMPDIR = jobsDir;
});
afterAll(() => {
  process.env.TMPDIR = savedTmp;
  rmSync(root, { recursive: true, force: true });
});
const leftovers = () => readdirSync(jobsDir).filter((n) => n.startsWith('d2-sticker-video-'));

describe('parseCrop', () => {
  it('reads x,y,w,h fractions and treats nothing as the whole frame', () => {
    expect(parseCrop(undefined)).toBeNull();
    expect(parseCrop('')).toBeNull();
    expect(parseCrop('0.1,0.2,0.5,0.5')).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.5 });
    expect(parseCrop([0, 0, 1, 1])).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  });

  it('refuses malformed crops or ones outside the frame', () => {
    for (const bad of ['1,2,3', 'a,b,c,d', '0.5,0,0.6,0.5', '-0.1,0,0.5,0.5', '0,0,0,0.5', '0,0,1,1,1', 'NaN,0,1,1', ',0,1,1', 42]) {
      expect(() => parseCrop(bad)).toThrow(VideoStickerError);
    }
  });
});

describe('clipRange', () => {
  it('accepts a whole short video or a stretch, and refuses anything longer than the limit', () => {
    expect(clipRange(10, undefined, undefined, 4.5)).toEqual({ start: 0, duration: 4.5 });
    expect(clipRange(10, '2', '7.5', 30)).toEqual({ start: 2, duration: 5.5 });
    expect(clipRange(10, 0, 10, null)).toEqual({ start: 0, duration: 10 });
    expect(clipRange(10, 5, 60, 8)).toEqual({ start: 5, duration: 3 }); // clamped to the video
    for (const [s, e, d] of [[undefined, undefined, 12], [0, 10.5, null], [3, 2, null], [-1, 2, null], ['x', 2, null], [1, 1.1, null]] as const) {
      expect(() => clipRange(10, s, e, d)).toThrow(VideoStickerError);
    }
  });
});

describe('runProcess', () => {
  it('kills a process that runs past its deadline', async () => {
    const res = await runProcess('sleep', ['5'], { timeoutMs: 100, nice: 0 });
    expect(res).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('kills a download whose files grow past the limit', async () => {
    const dir = mkdtempSync(join(root, 'watch-'));
    const res = await runProcess('sh', ['-c', `head -c 300000 /dev/zero > "${dir}/f"; sleep 5`], {
      timeoutMs: 4000,
      nice: 0,
      watch: { dir, maxBytes: 1000 },
    });
    expect(res).toMatchObject({ ok: false, reason: 'size' });
  });

  it('runs at a lower priority with nice', async () => {
    const res = await runProcess('sh', ['-c', 'nice'], { timeoutMs: 2000, nice: 7 });
    expect(res.ok).toBe(true);
    expect(Number(res.stdout.trim())).toBeGreaterThanOrEqual(7);
  });
});

describe.skipIf(!hasFfmpeg)('Conversion with the real ffmpeg', () => {
  const make = (name: string, seconds: number, withAudio: boolean) => {
    const file = join(root, name);
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=25:duration=${seconds}`];
    if (withAudio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'aac');
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', file);
    expect(spawnSync('ffmpeg', args).status).toBe(0);
    return readFileSync(file);
  };
  const config = testConfig({ stickerVideoNice: 0 });
  const service = createStickerVideoService(config);

  it('turns a short video into an animated WebP and an Opus sound of the same length', async () => {
    const clip = await service.fromUpload(1, make('a.mp4', 3, true), undefined, undefined);
    expect(sniffImage(clip.image)).toMatchObject({ ext: 'webp', animated: true });
    expect(webpSize(clip.image)).toEqual({ width: 320, height: 240 });
    expect(clip.image.length).toBeLessThanOrEqual(config.stickerMaxImageBytes);
    const sound = sniffAudio(clip.sound!);
    expect(sound?.mime).toBe('audio/ogg');
    expect(clip.durationMs).toBe(3000);
    expect(Math.abs(sound!.durationMs - clip.durationMs)).toBeLessThanOrEqual(60);
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it('cuts the chosen stretch and leaves a silent video without sound', async () => {
    const clip = await service.fromUpload(1, make('b.mp4', 12, false), '4', '6.5');
    expect(clip.durationMs).toBe(2500);
    expect(clip.sound).toBeNull();
    await expect(service.fromUpload(1, readFileSync(join(root, 'b.mp4')), undefined, undefined)).rejects.toMatchObject({ status: 400 });
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it('keeps only the cropped part of the frame', async () => {
    const clip = await service.fromUpload(1, make('c.mp4', 2, false), undefined, undefined, '0.25,0,0.5,1');
    expect(webpSize(clip.image)).toEqual({ width: 160, height: 240 });
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it('reads a GIF but refuses a disguised ffconcat list that points at local files', async () => {
    const gif = join(root, 'g.gif');
    expect(spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', gif]).status).toBe(0);
    const clip = await service.fromUpload(1, readFileSync(gif), undefined, undefined);
    expect(sniffImage(clip.image)).toMatchObject({ ext: 'webp' });

    // A "video" that is really a concat list of a file next to it: without the whitelists
    // ffprobe would happily open the other file and report its streams.
    make('vecino.mp4', 1, false);
    writeFileSync(join(root, 'trampa.mp4'), "ffconcat version 1.0\nfile 'vecino.mp4'\n");
    expect(await probeMedia(config, join(root, 'trampa.mp4'), Date.now() + 10_000)).toBeNull();
    expect(await probeVideoSize(config.ffprobePath, join(root, 'trampa.mp4'))).toBeNull();
    expect(await probeMedia(config, gif, Date.now() + 10_000)).toMatchObject({ hasVideo: true });
    expect(leftovers()).toEqual([]);
  }, 30_000);

  it('refuses something that is not a video and still cleans up', async () => {
    await expect(service.fromUpload(1, Buffer.from('esto no es un vídeo'), undefined, undefined)).rejects.toMatchObject({ status: 400 });
    expect(leftovers()).toEqual([]);
  });
});

/** Fake ffmpeg/ffprobe/yt-dlp: they write fixtures where the real ones would, and log calls. */
function fakeTools(opts: { sleep?: number; failFfmpeg?: boolean; duration?: number } = {}) {
  const dir = mkdtempSync(join(root, 'fake-'));
  const webp = join(dir, 'fixture.webp');
  writeFileSync(webp, sizedWebp(512, 288));
  const ogg = fileURLToPath(new URL('./fixtures/a.ogg', import.meta.url));
  const calls = join(dir, 'calls.log');
  const script = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const ffmpeg = script(
    'ffmpeg',
    `[ "$*" = "-hide_banner -loglevel error -version" ] && exit 0
${opts.sleep ? `sleep ${opts.sleep}` : ''}
${opts.failFfmpeg ? 'exit 1' : ''}
for a in "$@"; do case "$a" in *.webp) cp "${webp}" "$a";; *.ogg) cp "${ogg}" "$a";; esac; done`,
  );
  const ffprobe = script('ffprobe', `[ "$1" = "-version" ] && exit 0\necho '{"format":{"duration":"${opts.duration ?? 4}"},"streams":[{"codec_type":"video"},{"codec_type":"audio"}]}'`);
  const ytdlp = script('yt-dlp', `out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\nprintf 'clip' > "\${out//%(ext)s/mkv}"`);
  return { ffmpeg, ffprobe, ytdlp, log: () => readFileSync(calls, 'utf8') };
}

describe('Video sticker routes (fake ffmpeg)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  async function setup(tools = fakeTools(), overrides: Parameters<typeof testConfig>[0] = {}) {
    const app = buildApp(
      testConfig({ ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe, ytDlpPath: tools.ytdlp, stickerVideoNice: 0, ...overrides }),
    );
    await app.ready();
    apps.push(app);
    const cookie = await registerAndGetCookie(app, 'ana');
    const other = await registerAndGetCookie(app, 'bea');
    const upload = (c: string | undefined, query = '') =>
      app.inject({
        method: 'POST',
        url: `/api/stickers/video/upload${query}`,
        headers: { ...(c ? { cookie: c } : {}), 'content-type': 'application/octet-stream' },
        payload: Buffer.from('fake video bytes'),
      });
    const link = (c: string, payload: object) => app.inject({ method: 'POST', url: '/api/stickers/video/link', headers: { cookie: c }, payload });
    return { app, tools, cookie, other, upload, link };
  }

  it('requires authentication and reports whether the server can convert', async () => {
    const { app, cookie, upload } = await setup();
    expect((await upload(undefined)).statusCode).toBe(401);
    const res = await app.inject({ method: 'GET', url: '/api/stickers/video', headers: { cookie } });
    expect(res.json()).toMatchObject({ available: true, maxSec: 10 });
  });

  it('is unavailable (503) without ffmpeg', async () => {
    const tools = fakeTools();
    const { app, cookie, upload } = await setup(tools, { ffmpegPath: join(root, 'no-such-ffmpeg') });
    expect((await app.inject({ method: 'GET', url: '/api/stickers/video', headers: { cookie } })).json().available).toBe(false);
    expect((await upload(cookie)).statusCode).toBe(503);
  });

  it('converts an upload and answers the WebP and the sound for the client to save', async () => {
    const { cookie, upload, tools } = await setup();
    const res = await upload(cookie, '?start=0.5&end=3');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ durationMs: 2500, width: 512, height: 288 });
    expect(sniffImage(Buffer.from(body.image, 'base64'))?.ext).toBe('webp');
    expect(sniffAudio(Buffer.from(body.sound, 'base64'))?.mime).toBe('audio/ogg');
    const ffmpegCall = tools.log().split('\n').find((l) => l.startsWith('ffmpeg -hide_banner -loglevel error -nostdin'))!;
    expect(ffmpegCall).toContain('-ss 0.500 -t 2.500 -protocol_whitelist file -format_whitelist mov,matroska');
    expect(ffmpegCall).toContain('libwebp_anim');
    expect(ffmpegCall).toContain("fps=15,scale=w='min(512,iw)':h='min(512,ih)'");
    expect(ffmpegCall).toContain('libopus');
    expect(leftovers()).toEqual([]);
  });

  it('crops the frame before scaling when asked, and refuses a bad crop', async () => {
    const { cookie, upload, tools } = await setup();
    expect((await upload(cookie, '?start=0&end=2&crop=0.25,0,0.5,1')).statusCode).toBe(200);
    const ffmpegCall = tools.log().split('\n').find((l) => l.startsWith('ffmpeg -hide_banner -loglevel error -nostdin'))!;
    expect(ffmpegCall).toContain("-vf crop=w=iw*0.5000:h=ih*1.0000:x=iw*0.2500:y=ih*0.0000,fps=15,scale=");
    expect((await upload(cookie, '?start=0&end=2&crop=0.8,0,0.5,1')).statusCode).toBe(400);
    expect(leftovers()).toEqual([]);
  });

  it('refuses a stretch longer than the limit, or a long video without a stretch', async () => {
    const { cookie, upload } = await setup(fakeTools({ duration: 30 }));
    expect((await upload(cookie, '?start=0&end=12')).statusCode).toBe(400);
    expect((await upload(cookie)).statusCode).toBe(400);
    expect((await upload(cookie, '?start=20&end=29.5')).statusCode).toBe(200);
  });

  it('cleans up when the conversion fails', async () => {
    const { cookie, upload } = await setup(fakeTools({ failFfmpeg: true }));
    expect((await upload(cookie)).statusCode).toBe(422);
    expect(leftovers()).toEqual([]);
  });

  it('downloads only the chosen stretch of a link, with the size limit, and converts it', async () => {
    const { cookie, link, tools } = await setup();
    expect((await link(cookie, { url: 'http://127.0.0.1/x', start: 0, end: 2 })).statusCode).toBe(400);
    expect((await link(cookie, { url: 'https://www.youtube.com/watch?v=abc', start: 0, end: 11 })).statusCode).toBe(400);
    const res = await link(cookie, { url: 'https://www.youtube.com/watch?v=abc', start: 30, end: 33.5 });
    expect(res.statusCode).toBe(200);
    expect(res.json().durationMs).toBe(3500);
    const call = tools.log().split('\n').find((l) => l.startsWith('yt-dlp'))!;
    expect(call).toContain('--download-sections *30.000-33.500');
    expect(call).toContain('--max-filesize 31457280');
    expect(call).toContain('--use-extractors default,-generic');
    expect(call).toContain('-- https://www.youtube.com/watch?v=abc');
    expect(leftovers()).toEqual([]);
  });

  it('converts one video at a time: one job per person, and a full queue is refused', async () => {
    const { cookie, other, upload } = await setup(fakeTools({ sleep: 1 }), { stickerVideoMaxQueue: 0 });
    const first = upload(cookie);
    await new Promise((r) => setTimeout(r, 150));
    expect((await upload(cookie)).statusCode).toBe(409); // same person
    expect((await upload(other)).statusCode).toBe(429); // queue of 0
    expect((await first).statusCode).toBe(200);
  });
});
