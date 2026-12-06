import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sniffAudio, sniffImage } from '../src/stickerMedia.js';
import { fakePng, fakeWebp } from './stickerFixtures.js';

const audio = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe('sniffAudio', () => {
  it.each([
    ['a.mp3', 'audio/mpeg', 2038],
    ['a.opus', 'audio/ogg', 2000],
    ['a.ogg', 'audio/ogg', 2000],
    ['a.m4a', 'audio/mp4', 2000],
  ])('detects %s and measures its duration', (file, mime, ms) => {
    const info = sniffAudio(audio(file));
    expect(info?.mime).toBe(mime);
    expect(Math.abs(info!.durationMs - ms)).toBeLessThan(80);
  });

  it('rejects text, truncated and empty buffers', () => {
    expect(sniffAudio(Buffer.from('hello world, definitely not audio'))).toBeNull();
    expect(sniffAudio(Buffer.alloc(0))).toBeNull();
    expect(sniffAudio(audio('a.m4a').subarray(0, 40))).toBeNull();
    expect(sniffAudio(Buffer.from('OggS' + 'x'.repeat(100)))).toBeNull();
  });
});

describe('sniffImage', () => {
  it('detects webp/png (animated flag) and rejects the rest', () => {
    expect(sniffImage(fakeWebp({ animated: true }))).toMatchObject({ mime: 'image/webp', animated: true });
    expect(sniffImage(fakeWebp())).toMatchObject({ animated: false });
    expect(sniffImage(fakePng())).toMatchObject({ mime: 'image/png' });
    expect(sniffImage(Buffer.from('GIF89a......'))).toBeNull();
    expect(sniffImage(fakeWebp().subarray(0, 20))).toBeNull(); // truncated RIFF
  });
});
