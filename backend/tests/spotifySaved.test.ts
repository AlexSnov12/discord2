import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { buildRestApp, registerAndGetCookie, testConfig } from './helpers.js';
import { createFakeYtDlp, type FakeYtDlp } from './fakeYtDlp.js';
import { clearSpotifyCache } from '../src/spotify.js';
import type { DB } from '../src/db.js';

const ID = '37i9dQZF1DXcBWIGoYBM5M';
const SP_URL = `https://open.spotify.com/playlist/${ID}`;
const embed = (trackList: unknown[]) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity: { name: 'Mi Spotify', trackList } } } } } })}</script>`;
const yt = (id: string, title: string, channel: string, duration: number) => ({ id, title, channel, duration });
const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

describe('Spotify and pasted playlists', () => {
  let fake: FakeYtDlp;
  let app: FastifyInstance;
  let db: DB;
  let ana: string;
  let beto: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    clearSpotifyCache();
    fake = createFakeYtDlp();
    ({ app, db } = await buildRestApp(testConfig({ ytDlpPath: fake.bin, ytSearchGapMs: 0 })));
    ana = await registerAndGetCookie(app, 'admin1');
    beto = await registerAndGetCookie(app, 'beto');
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // Light-weight in-process requests keep using app.inject, which does not touch global fetch.
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string | undefined, payload?: unknown) =>
    app.inject({ method, url, headers: cookie ? { cookie } : {}, payload: payload as never });

  async function resolved(id: number) {
    for (let i = 0; i < 100; i++) {
      const d = (await call('GET', `/api/playlists/${id}`, ana)).json();
      if (d.pendingCount === 0) return d;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('resolver did not finish');
  }

  it('previews a Spotify list from the embed and reports private lists / format changes clearly', async () => {
    fetchMock.mockResolvedValueOnce(html(embed([{ title: 'DtMF', subtitle: 'Bad Bunny', duration: 237117 }])));
    const ok = await call('GET', `/api/media/spotify-info?url=${encodeURIComponent(SP_URL + '?si=x')}`, ana);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ title: 'Mi Spotify', tracks: [{ artist: 'Bad Bunny', title: 'DtMF', durationSec: 237 }] });
    // The fetched URL is rebuilt from the id, never the user's string.
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://open.spotify.com/embed/playlist/${ID}`);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });

    clearSpotifyCache();
    fetchMock.mockResolvedValueOnce(html('not found', 404));
    const priv = await call('GET', `/api/media/spotify-info?url=${encodeURIComponent(SP_URL)}`, ana);
    expect(priv.statusCode).toBe(404);
    expect(priv.json().code).toBe('private_or_missing');

    fetchMock.mockResolvedValueOnce(html('<html>otra cosa</html>'));
    const changed = await call('GET', `/api/media/spotify-info?url=${encodeURIComponent(SP_URL.replace(ID, '1'.repeat(22)))}`, ana);
    expect(changed.statusCode).toBe(502);
    expect(changed.json().code).toBe('format_changed');
  });

  it('never fetches non-Spotify urls (no SSRF)', async () => {
    for (const u of ['http://127.0.0.1:3000/x', 'https://evil.example/playlist/' + ID, 'https://open.spotify.com.evil.example/playlist/' + ID]) {
      const r = await call('GET', `/api/media/spotify-info?url=${encodeURIComponent(u)}`, ana);
      expect(r.statusCode).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves a Spotify list, resolves every track to YouTube in the background and stores the result', async () => {
    fetchMock.mockResolvedValueOnce(
      html(
        embed([
          { title: 'DtMF', subtitle: 'Bad Bunny', duration: 237000 },
          { title: 'Despechá', subtitle: 'ROSALÍA', duration: 157000 },
          { title: 'Rareza', subtitle: 'Nadie', duration: 200000 },
        ]),
      ),
    );
    fake.setSearch('Bad Bunny DtMF', { entries: [yt('aaaaaaaaaaa', 'Bad Bunny - DtMF (Live)', 'Fan', 300), yt('bbbbbbbbbbb', 'Bad Bunny - DtMF (Video Oficial)', 'Bad Bunny', 238)] });
    fake.setSearch('ROSALÍA Despechá', { entries: [yt('ccccccccccc', 'Despechá', 'Otro canal', 190)] }); // wrong duration → doubtful
    fake.setSearch('Nadie Rareza', { entries: [] }); // no results → doubtful? none → unresolved

    const res = await call('POST', '/api/playlists', ana, { url: SP_URL });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ source: 'spotify', trackCount: 3 });
    const done = await resolved(res.json().id);
    expect(done.tracks.map((t: { status: string }) => t.status)).toEqual(['ok', 'doubtful', 'unresolved']);
    expect(done.tracks[0]).toMatchObject({ url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', channel: 'Bad Bunny', durationSec: 238, sourceArtist: 'Bad Bunny', sourceTitle: 'DtMF' });
    expect(done.tracks[2].url).toBe('');
    expect(done).toMatchObject({ pendingCount: 0, doubtfulCount: 2 });

    // Opening the list later reads only the local table: no new searches.
    const callsBefore = readFileSync(fake.callsFile, 'utf8').trim().split('\n').length;
    await call('GET', `/api/playlists/${res.json().id}`, beto);
    await call('GET', '/api/playlists', beto);
    expect(readFileSync(fake.callsFile, 'utf8').trim().split('\n')).toHaveLength(callsBefore);
    expect(callsBefore).toBe(3);

    const dup = await call('POST', '/api/playlists', beto, { url: SP_URL });
    expect(dup.statusCode).toBe(409);
  });

  it('saves a pasted list and resolves it', async () => {
    fake.setSearch('Queen Bohemian Rhapsody', { entries: [yt('ddddddddddd', 'Queen - Bohemian Rhapsody (Official Video)', 'Queen Official', 359)] });
    const bad = await call('POST', '/api/playlists/paste', beto, { name: 'x', text: Array.from({ length: 301 }, (_, i) => `a - ${i}`).join('\n') });
    expect(bad.statusCode).toBe(400);
    const res = await call('POST', '/api/playlists/paste', beto, { name: ' Mi pegado ', text: 'Queen - Bohemian Rhapsody' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ name: 'Mi pegado', source: 'paste', createdBy: 'beto', canDelete: true });
    const done = await resolved(res.json().id);
    expect(done.tracks[0]).toMatchObject({ status: 'ok', url: 'https://www.youtube.com/watch?v=ddddddddddd' });
  });

  it('runs searches one at a time (rate limited by a gap between searches)', async () => {
    const slow = await buildRestApp(testConfig({ ytDlpPath: fake.bin, ytSearchGapMs: 150 }));
    const cookie = await registerAndGetCookie(slow.app, 'user1');
    fake.setSearch('a one', { entries: [] });
    const t0 = Date.now();
    const r = await slow.app.inject({ method: 'POST', url: '/api/playlists/paste', headers: { cookie }, payload: { name: 'n', text: 'a - one\nb - two\nc - three' } });
    for (let i = 0; i < 100; i++) {
      const d = (await slow.app.inject({ method: 'GET', url: `/api/playlists/${r.json().id}`, headers: { cookie } })).json();
      if (d.pendingCount === 0) break;
      await new Promise((x) => setTimeout(x, 20));
    }
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 150 - 10) // 3 searches → at least 2 gaps;
    await slow.app.close();
  });

  it('"Cambiar" stores a manual choice that refresh keeps, while refresh retries unresolved tracks', async () => {
    fetchMock.mockImplementation(async () =>
      html(embed([{ title: 'DtMF', subtitle: 'Bad Bunny', duration: 237000 }, { title: 'Rareza', subtitle: 'Nadie', duration: 200000 }])),
    );
    fake.setSearch('Bad Bunny DtMF', { entries: [yt('aaaaaaaaaaa', 'Otra cosa', 'X', 100)] });
    fake.setSearch('Nadie Rareza', { entries: [] });
    const id = (await call('POST', '/api/playlists', ana, { url: SP_URL })).json().id;
    const first = await resolved(id);
    const [t0, t1] = first.tracks;
    expect(t0.status).toBe('doubtful');
    expect(t1.status).toBe('unresolved');

    const bad = await call('PUT', `/api/playlists/${id}/items/${t0.id}`, beto, { url: 'https://evil.example/watch?v=ccccccccccc' });
    expect(bad.statusCode).toBe(400);
    const put = await call('PUT', `/api/playlists/${id}/items/${t0.id}`, beto, {
      url: 'https://youtu.be/ccccccccccc?si=1',
      title: 'Bad Bunny - DtMF (Video Oficial)',
      channel: 'Bad Bunny',
      durationSec: 237,
      thumbnail: null,
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().tracks[0]).toMatchObject({ status: 'manual', url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Bad Bunny - DtMF (Video Oficial)' });
    expect((await call('PUT', `/api/playlists/${id}/items/99999`, beto, { url: 'https://youtu.be/ccccccccccc' })).statusCode).toBe(404);

    // Now YouTube finds the previously missing track; refresh retries it but keeps the manual pick untouched.
    fake.setSearch('Nadie Rareza', { entries: [yt('eeeeeeeeeee', 'Nadie - Rareza', 'Nadie', 200)] });
    fake.setSearch('Bad Bunny DtMF', { entries: [yt('fffffffffff', 'Bad Bunny - DtMF', 'Bad Bunny', 237)] });
    const refreshed = await call('POST', `/api/playlists/${id}/refresh`, beto, undefined);
    expect(refreshed.statusCode).toBe(200);
    const after = await resolved(id);
    expect(after.tracks[0]).toMatchObject({ id: t0.id, status: 'manual', url: 'https://www.youtube.com/watch?v=ccccccccccc' });
    expect(after.tracks[1]).toMatchObject({ status: 'ok', url: 'https://www.youtube.com/watch?v=eeeeeeeeeee' });
  });

  it('refresh of a Spotify list adds new tracks, drops removed ones and keeps existing matches without searching them again', async () => {
    fetchMock.mockResolvedValueOnce(html(embed([{ title: 'Uno', subtitle: 'A', duration: 100000 }, { title: 'Dos', subtitle: 'B', duration: 100000 }])));
    fake.setSearch('A Uno', { entries: [yt('aaaaaaaaaaa', 'A - Uno', 'A', 100)] });
    fake.setSearch('B Dos', { entries: [yt('bbbbbbbbbbb', 'B - Dos', 'B', 100)] });
    fake.setSearch('C Tres', { entries: [yt('ccccccccccc', 'C - Tres', 'C', 100)] });
    const id = (await call('POST', '/api/playlists', ana, { url: SP_URL })).json().id;
    await resolved(id);
    const searchesBefore = readFileSync(fake.callsFile, 'utf8').trim().split('\n').length;

    fetchMock.mockResolvedValueOnce(html(embed([{ title: 'Tres', subtitle: 'C', duration: 100000 }, { title: 'Uno', subtitle: 'A', duration: 100000 }])));
    expect((await call('POST', `/api/playlists/${id}/refresh`, ana, undefined)).statusCode).toBe(200);
    const after = await resolved(id);
    expect(after.tracks.map((t: { sourceTitle: string }) => t.sourceTitle)).toEqual(['Tres', 'Uno']);
    expect(after.tracks.map((t: { url: string }) => t.url)).toEqual(['https://www.youtube.com/watch?v=ccccccccccc', 'https://www.youtube.com/watch?v=aaaaaaaaaaa']);
    expect(readFileSync(fake.callsFile, 'utf8').trim().split('\n')).toHaveLength(searchesBefore + 1); // only "Tres"
    expect((db.prepare('SELECT COUNT(*) AS n FROM saved_playlist_items').get() as { n: number }).n).toBe(2);
  });
});
