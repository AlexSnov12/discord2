import { describe, expect, it } from 'vitest';
import { parseEmbedHtml, parseSpotifyUrl, SpotifyError } from '../src/spotify.js';
import { parseTrackLines, PasteError } from '../src/trackLines.js';
import { pickBest, scoreCandidate, type Candidate } from '../src/trackMatch.js';

const embedHtml = (entity: unknown) =>
  `<!DOCTYPE html><html><head><title>Spotify</title></head><body><div id="__next"></div>` +
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script></body></html>`;

describe('parseSpotifyUrl', () => {
  const id = '37i9dQZF1DXcBWIGoYBM5M';
  it('accepts open.spotify.com playlists and albums in their usual shapes', () => {
    expect(parseSpotifyUrl(`https://open.spotify.com/playlist/${id}?si=abc`)).toEqual({ kind: 'playlist', id });
    expect(parseSpotifyUrl(`https://open.spotify.com/intl-es/playlist/${id}`)).toEqual({ kind: 'playlist', id });
    expect(parseSpotifyUrl(`https://open.spotify.com/embed/album/${id}`)).toEqual({ kind: 'album', id });
  });
  it('rejects other hosts, look-alikes, credentials, other kinds and bad ids', () => {
    for (const u of [
      `https://evil.example/playlist/${id}`,
      `https://open.spotify.com.evil.example/playlist/${id}`,
      `https://evil.example/open.spotify.com/playlist/${id}`,
      `https://user:pw@open.spotify.com/playlist/${id}`,
      `https://open.spotify.com/track/${id}`,
      'https://open.spotify.com/playlist/short',
      `ftp://open.spotify.com/playlist/${id}`,
      `http://127.0.0.1/playlist/${id}`,
      'no es url',
    ]) {
      expect(parseSpotifyUrl(u)).toBeNull();
    }
  });
});

describe('parseEmbedHtml', () => {
  it('reads name, artist, title and duration (ms → s) from the embed data', () => {
    const r = parseEmbedHtml(
      embedHtml({
        name: 'Today’s Top Hits',
        trackList: [
          { title: 'DtMF', subtitle: 'Bad Bunny', duration: 237117 },
          { title: 'Sin duración', subtitle: 'A B' },
          { subtitle: 'sin título' },
        ],
      }),
    );
    expect(r.name).toBe('Today’s Top Hits');
    expect(r.tracks).toEqual([
      { artist: 'Bad Bunny', title: 'DtMF', durationSec: 237 },
      { artist: 'A B', title: 'Sin duración', durationSec: null },
    ]);
  });
  it('caps tracks at 300', () => {
    const trackList = Array.from({ length: 400 }, (_, i) => ({ title: `t${i}`, subtitle: 'x', duration: 1000 }));
    expect(parseEmbedHtml(embedHtml({ name: 'n', trackList })).tracks).toHaveLength(300);
  });
  it('reports private/missing lists, format changes and empty lists with clear codes', () => {
    const code = (html: string) => {
      try {
        parseEmbedHtml(html);
      } catch (e) {
        return (e as SpotifyError).code;
      }
      return 'no error';
    };
    expect(code('<html><body>nada</body></html>')).toBe('format_changed');
    expect(code('<script id="__NEXT_DATA__" type="application/json">{no json</script>')).toBe('format_changed');
    expect(code(embedHtml(undefined))).toBe('private_or_missing');
    expect(code(embedHtml({ name: 'x', tracks: [] }))).toBe('format_changed');
    expect(code(embedHtml({ name: 'x', trackList: [] }))).toBe('empty');
  });
});

describe('parseTrackLines', () => {
  it('parses "artista - título" lines with hyphen, en and em dashes and free text', () => {
    expect(parseTrackLines('Bad Bunny - DtMF\n\nRosalía – Despechá\nQueen — Bohemian Rhapsody\nsolo un título\n  ')).toEqual([
      { artist: 'Bad Bunny', title: 'DtMF', durationSec: null },
      { artist: 'Rosalía', title: 'Despechá', durationSec: null },
      { artist: 'Queen', title: 'Bohemian Rhapsody', durationSec: null },
      { artist: '', title: 'solo un título', durationSec: null },
    ]);
  });
  it('keeps hyphens inside names (only " - " with spaces splits)', () => {
    expect(parseTrackLines('Jay-Z - Run This Town')).toEqual([{ artist: 'Jay-Z', title: 'Run This Town', durationSec: null }]);
  });
  it('parses simple CSV with quotes, optional duration and header order', () => {
    expect(parseTrackLines('artista,título,duración\n"Earth, Wind & Fire",September,3:35\nQueen,"Don""t Stop Me Now"')).toEqual([
      { artist: 'Earth, Wind & Fire', title: 'September', durationSec: 215 },
      { artist: 'Queen', title: 'Don"t Stop Me Now', durationSec: null },
    ]);
    expect(parseTrackLines('title,artist\nSeptember,Earth Wind & Fire')).toEqual([
      { artist: 'Earth Wind & Fire', title: 'September', durationSec: null },
    ]);
  });
  it('enforces the 300 line limit and rejects empty or oversize input', () => {
    expect(parseTrackLines(Array.from({ length: 300 }, (_, i) => `a - t${i}`).join('\n'))).toHaveLength(300);
    expect(() => parseTrackLines(Array.from({ length: 301 }, (_, i) => `a - t${i}`).join('\n'))).toThrow(PasteError);
    expect(() => parseTrackLines('  \n \n')).toThrow(PasteError);
    expect(() => parseTrackLines('a - ' + 'x'.repeat(300))).toThrow(PasteError);
  });
});

describe('track matching', () => {
  const wanted = { artist: 'Bad Bunny', title: 'DtMF', durationSec: 237 };
  const cand = (over: Partial<Candidate>): Candidate => ({ url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'x', channel: null, durationSec: null, thumbnail: null, ...over });
  const official = cand({ title: 'Bad Bunny - DtMF (Video Oficial)', channel: 'Bad Bunny', durationSec: 238 });

  it('prefers the candidate with matching duration and words', () => {
    const live = cand({ url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Bad Bunny - DtMF (Live)', channel: 'Fan', durationSec: 300 });
    const best = pickBest(wanted, [live, official])!;
    expect(best.candidate).toBe(official);
    expect(best.doubtful).toBe(false);
  });
  it('penalizes live/cover/karaoke unless the user asked for it, and marks them doubtful', () => {
    expect(scoreCandidate(wanted, cand({ title: 'Bad Bunny DtMF karaoke', durationSec: 237 })).penalized).toBe(true);
    expect(scoreCandidate({ ...wanted, title: 'DtMF (Live)' }, cand({ title: 'Bad Bunny DtMF live', durationSec: 237 })).penalized).toBe(false);
    const onlyCover = pickBest(wanted, [cand({ title: 'Bad Bunny - DtMF cover', channel: 'Bad Bunny', durationSec: 237 })])!;
    expect(onlyCover.doubtful).toBe(true);
  });
  it('marks as doubtful a wrong-duration, wrong-title result and returns null without candidates', () => {
    expect(pickBest(wanted, [cand({ title: 'Otra cosa distinta', durationSec: 100 })])!.doubtful).toBe(true);
    expect(pickBest(wanted, [])).toBeNull();
  });
  it('uses the lower threshold when the duration is unknown', () => {
    const w = { artist: 'Queen', title: 'Bohemian Rhapsody', durationSec: null };
    expect(pickBest(w, [cand({ title: 'Queen - Bohemian Rhapsody (Official Video)', channel: 'Queen Official', durationSec: 359 })])!.doubtful).toBe(false);
    expect(pickBest(w, [cand({ title: 'Bohemian cat', durationSec: 359 })])!.doubtful).toBe(true);
  });
});
