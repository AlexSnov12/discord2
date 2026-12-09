import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileTitle, fetchMediaTitle } from '../src/mediaTitle.js';
import { testConfig } from './helpers.js';
import { createFakeYtDlp } from './fakeYtDlp.js';

describe('media titles for links added without one', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('uses the file name of direct media links', () => {
    expect(fileTitle(new URL('https://example.com/musica/Mi%20canci%C3%B3n_final.mp3'))).toBe('Mi canción final');
    expect(fileTitle(new URL('https://example.com/watch?v=1'))).toBeNull();
  });

  it('resolves YouTube watch?v=...&list=... and youtu.be/... via oEmbed without invoking yt-dlp', async () => {
    const fake = createFakeYtDlp();
    dirs.push(fake.dir);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes(encodeURIComponent('https://www.youtube.com/watch?v=abc123'))) {
        return new Response(JSON.stringify({ title: '  Canción de lista  ' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes(encodeURIComponent('https://www.youtube.com/watch?v=dQw4w9WgXcQ'))) {
        return new Response(JSON.stringify({ title: 'Never Gonna Give You Up' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const cfg = testConfig({ ytDlpPath: fake.bin });
    await expect(
      fetchMediaTitle(cfg, new URL('https://www.youtube.com/watch?v=abc123&list=PL999&index=2')),
    ).resolves.toBe('Canción de lista');
    await expect(
      fetchMediaTitle(cfg, new URL('https://youtu.be/dQw4w9WgXcQ?si=xyz')),
    ).resolves.toBe('Never Gonna Give You Up');
    await expect(
      fetchMediaTitle(cfg, new URL('https://music.youtube.com/shorts/abc123')),
    ).resolves.toBe('Canción de lista');
    await expect(
      fetchMediaTitle(cfg, new URL('https://m.youtube.com/live/dQw4w9WgXcQ')),
    ).resolves.toBe('Never Gonna Give You Up');

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(existsSync(fake.callsFile)).toBe(false);
  });

  it('falls back to yt-dlp when oEmbed returns an error or network failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd2-oembed-fallback-'));
    dirs.push(dir);
    const bin = join(dir, 'yt-dlp');
    writeFileSync(bin, '#!/bin/bash\necho "Título desde yt-dlp"\n');
    chmodSync(bin, 0o755);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    await expect(
      fetchMediaTitle(testConfig({ ytDlpPath: bin }), new URL('https://www.youtube.com/watch?v=abc123')),
    ).resolves.toBe('Título desde yt-dlp');

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network error'); }));
    const fake = createFakeYtDlp(); // exits 1 -> null
    dirs.push(fake.dir);
    await expect(
      fetchMediaTitle(testConfig({ ytDlpPath: fake.bin }), new URL('https://youtu.be/dQw4w9WgXcQ')),
    ).resolves.toBeNull();
    expect(existsSync(fake.callsFile)).toBe(true);
  });

  it('returns null when yt-dlp cannot tell', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
    const fake = createFakeYtDlp(); // nothing set: the fake exits with an error
    dirs.push(fake.dir);
    expect(await fetchMediaTitle(testConfig({ ytDlpPath: fake.bin }), new URL('https://youtu.be/dQw4w9WgXcQ'))).toBeNull();
  });
});
