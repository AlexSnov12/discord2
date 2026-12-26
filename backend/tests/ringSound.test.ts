import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { buildApp } from '../src/index.js';
import { sniffRingAudio } from '../src/ringAudio.js';
import { FALLBACK_RING_URL, RingTone } from '../src/ringTone.js';
import { RING_SOUND_MAX_BYTES } from '../src/routes/ringSound.js';
import { registerAndGetCookie, testConfig } from './helpers.js';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name));
const hasFfprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

/** PCM WAV: 8 kHz, 8-bit mono (8000 bytes per second). */
function wav(seconds: number): Buffer {
  const dataBytes = Math.round(8000 * seconds);
  const buf = Buffer.alloc(44 + dataBytes, 0x80);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sample rate
  buf.writeUInt32LE(8000, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

describe('sniffRingAudio', () => {
  it('recognises each accepted format by its bytes and measures it', () => {
    const cases: Array<[Buffer, string, string]> = [
      [fixture('a.mp3'), 'mp3', 'audio/mpeg'],
      [fixture('a.ogg'), 'ogg', 'audio/ogg'],
      [fixture('a.opus'), 'ogg', 'audio/ogg'],
      [fixture('a.m4a'), 'm4a', 'audio/mp4'],
      [fixture('ring.flac'), 'flac', 'audio/flac'],
      [fixture('ring.aac'), 'aac', 'audio/aac'],
      [wav(2), 'wav', 'audio/wav'],
    ];
    for (const [buf, ext, mime] of cases) {
      const info = sniffRingAudio(buf);
      expect(info, ext).toMatchObject({ ext, mime });
      expect(info!.durationMs, ext).toBeGreaterThan(0);
    }
    expect(sniffRingAudio(wav(2))!.durationMs).toBe(2000);
    expect(Math.abs(sniffRingAudio(fixture('ring.flac'))!.durationMs! - 1500)).toBeLessThan(50);
    expect(Math.abs(sniffRingAudio(fixture('ring.aac'))!.durationMs! - 1500)).toBeLessThan(150);
  });

  it('knows WebM but leaves its duration to ffprobe', () => {
    expect(sniffRingAudio(fixture('ring.webm'))).toEqual({ ext: 'webm', mime: 'audio/webm', durationMs: null });
  });

  it('refuses what is not audio, whatever it is called, and video-only MP4', () => {
    expect(sniffRingAudio(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(sniffRingAudio(Buffer.from('\x89PNG\r\n\x1a\n0000000000000000', 'latin1'))).toBeNull();
    expect(sniffRingAudio(fixture('video-only.mp4'))).toBeNull();
    expect(sniffRingAudio(Buffer.alloc(4))).toBeNull();
  });
});

describe('«Llamar a todos» sound API', () => {
  const apps: FastifyInstance[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  const makeApp = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-ringsound-'));
    dirs.push(dir);
    const ringCacheDir = join(dir, 'ring');
    const config = testConfig({ ringCacheDir });
    const app = buildApp(config);
    await app.ready();
    apps.push(app);
    const admin = await registerAndGetCookie(app, 'ana'); // first user is admin
    const member = await registerAndGetCookie(app, 'beto');
    return { app, admin, member, ringCacheDir, config };
  };
  const upload = (app: FastifyInstance, body: Buffer, cookie?: string, name = 'tono.mp3') =>
    app.inject({
      method: 'PUT',
      url: `/api/ring-sound?name=${encodeURIComponent(name)}`,
      payload: body,
      headers: { 'content-type': 'application/octet-stream', ...(cookie ? { cookie } : {}) },
    });
  const ringFiles = (dir: string) => readdirSync(dir).filter((n) => n.startsWith('custom'));

  it('starts with the default ring', async () => {
    const { app, admin } = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/ring-sound', headers: { cookie: admin } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ custom: null, url: FALLBACK_RING_URL, maxBytes: RING_SOUND_MAX_BYTES, callSeconds: 45 });
  });

  it('only lets the admin read, upload or reset it', async () => {
    const { app, member } = await makeApp();
    expect((await upload(app, fixture('a.mp3'))).statusCode).toBe(401);
    expect((await upload(app, fixture('a.mp3'), member)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/ring-sound', headers: { cookie: member } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: '/api/ring-sound', headers: { cookie: member } })).statusCode).toBe(403);
  });

  it('stores the upload, serves it as the ring and keeps only the last one', async () => {
    const { app, admin, ringCacheDir } = await makeApp();
    const first = await upload(app, fixture('a.mp3'), admin, 'Mi tono.mp3');
    expect(first.statusCode).toBe(200);
    expect(first.json().custom).toMatchObject({ name: 'Mi tono.mp3', mime: 'audio/mpeg', size: fixture('a.mp3').length });
    const firstUrl = first.json().url as string;
    expect(firstUrl).toMatch(/^\/api\/media\/ring\?v=c[0-9a-f]{16}$/);

    const served = await app.inject({ method: 'GET', url: firstUrl, headers: { cookie: admin } });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe('audio/mpeg');
    expect(served.rawPayload.equals(fixture('a.mp3'))).toBe(true);

    // A new one replaces it: the URL changes (clients fetch it without reinstalling) and the old file is gone.
    const second = await upload(app, fixture('a.ogg'), admin, 'otro.ogg');
    expect(second.statusCode).toBe(200);
    expect(second.json().url).not.toBe(firstUrl);
    expect(ringFiles(ringCacheDir).sort()).toEqual(['custom.json', expect.stringMatching(/^custom-[0-9a-f]{16}\.ogg$/)].sort());
    const again = await app.inject({ method: 'GET', url: second.json().url, headers: { cookie: admin } });
    expect(again.headers['content-type']).toBe('audio/ogg');
  });

  it('survives a restart and goes back to the default ring, deleting the file', async () => {
    const { app, admin, ringCacheDir, config } = await makeApp();
    await upload(app, fixture('a.m4a'), admin, 'tono.m4a');
    const log = { info: () => undefined, warn: () => undefined };
    const restarted = new RingTone(config, log);
    expect(restarted.customInfo()).toMatchObject({ name: 'tono.m4a', mime: 'audio/mp4' });
    expect(restarted.audioUrl()).toMatch(/\?v=c/);

    const res = await app.inject({ method: 'DELETE', url: '/api/ring-sound', headers: { cookie: admin } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ custom: null, url: FALLBACK_RING_URL });
    expect(ringFiles(ringCacheDir)).toEqual([]);
    expect(new RingTone(config, log).customInfo()).toBeNull();
  });

  it('refuses a file that is not audio even if it is named .mp3, and keeps the previous sound', async () => {
    const { app, admin } = await makeApp();
    await upload(app, fixture('a.mp3'), admin);
    const res = await upload(app, Buffer.from('<?php echo 1; ?>'.repeat(10)), admin, 'tono.mp3');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/No es un audio válido/);
    const status = await app.inject({ method: 'GET', url: '/api/ring-sound', headers: { cookie: admin } });
    expect(status.json().custom.mime).toBe('audio/mpeg');
  });

  it('refuses sounds that are too long or too large', async () => {
    const { app, admin } = await makeApp();
    const long = await upload(app, wav(61), admin, 'largo.wav');
    expect(long.statusCode).toBe(400);
    expect(long.json().error).toMatch(/más de 60 s/);
    expect((await upload(app, wav(59), admin, 'casi.wav')).statusCode).toBe(200);
    const huge = Buffer.concat([wav(1), Buffer.alloc(RING_SOUND_MAX_BYTES)]);
    expect((await upload(app, huge, admin, 'enorme.wav')).statusCode).toBe(413);
  });

  it.skipIf(!hasFfprobe)('measures WebM with ffprobe', async () => {
    const { app, admin } = await makeApp();
    const res = await upload(app, fixture('ring.webm'), admin, 'tono.webm');
    expect(res.statusCode).toBe(200);
    expect(res.json().custom).toMatchObject({ mime: 'audio/webm' });
    expect(Math.abs(res.json().custom.durationMs - 1500)).toBeLessThan(100);
  });

  it('sends the uploaded sound in «Llamar a todos»', async () => {
    const { app, admin, member } = await makeApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { url } = (await upload(app, fixture('a.mp3'), admin)).json() as { url: string };
    const { channels } = (await app.inject({ method: 'GET', url: '/api/channels', headers: { cookie: admin } })).json() as {
      channels: Array<{ id: number; type: string }>;
    };
    const voice = channels.find((c) => c.type === 'voice')!;
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    const open = (cookie: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`, { headers: { cookie } });
        ws.on('message', (data) => {
          if (JSON.parse(data.toString()).type === 'hello') resolve(ws);
        });
        ws.once('error', reject);
      });
    const caller = await open(admin);
    const callee = await open(member);
    try {
      const ring = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no voice:ring')), 3000);
        callee.on('message', (data) => {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'voice:ring') {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });
      caller.send(JSON.stringify({ type: 'voice:ring-all', channelId: voice.id }));
      expect((await ring).audioUrl).toBe(url);
    } finally {
      caller.terminate();
      callee.terminate();
    }
  });
});

// Leftover `.part` files of an interrupted upload never count as the sound.
describe('RingTone custom sound on disk', () => {
  it('ignores a sidecar whose file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-ringsound-'));
    try {
      writeFileSync(join(dir, 'custom.json'), JSON.stringify({ file: 'custom-0123456789abcdef.mp3', mime: 'audio/mpeg' }));
      const ring = new RingTone(testConfig({ ringCacheDir: dir }), { info: () => undefined, warn: () => undefined });
      expect(ring.customInfo()).toBeNull();
      expect(ring.audioUrl()).toBe(FALLBACK_RING_URL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
