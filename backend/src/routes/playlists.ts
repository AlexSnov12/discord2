import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { type DB, userNameSql } from '../db.js';
import { requireAuth } from '../auth.js';
import { randomUUID } from 'node:crypto';
import { isSafeThumbnailUrl, validateSharedMediaUrl, youTubeVideoId } from '../urls.js';
import { createResolver } from '../resolver.js';
import { fetchSpotifyList, parseSpotifyUrl, SpotifyError, type SpotifyTrack } from '../spotify.js';
import { parseTrackLines, PasteError } from '../trackLines.js';
import { canonicalPlaylistUrl, importYouTubePlaylist, type ImportedPlaylist } from '../playlistImport.js';

const MAX_CONCURRENT_IMPORTS = 3;
const MAX_SAVED_PLAYLISTS = 100;

export function registerPlaylistRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  const resolver = createResolver(db, config);
  resolver.kick(); // resume tracks left pending by a restart
  let activeImports = 0;

  const insertPlaylist = db.prepare(
    'INSERT INTO saved_playlists (name, source, source_url, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertPending = db.prepare(
    "INSERT INTO saved_playlist_items (playlist_id, position, url, title, status, source_artist, source_title, source_duration_sec, created_at) VALUES (?, ?, '', ?, 'pending', ?, ?, ?, ?)",
  );
  const insertItem = db.prepare(
    'INSERT INTO saved_playlist_items (playlist_id, position, url, title, channel, duration_sec, thumbnail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const touchPlaylist = db.prepare('UPDATE saved_playlists SET name = ?, updated_at = ? WHERE id = ?');
  const findBySource = db.prepare('SELECT id FROM saved_playlists WHERE source_url = ?');
  const countPlaylists = db.prepare('SELECT COUNT(*) AS n FROM saved_playlists');
  const getPlaylist = db.prepare(
    `SELECT p.id, p.name, p.source, p.source_url AS sourceUrl, p.created_by AS createdById, ${userNameSql('u')} AS createdBy,
            p.created_at AS createdAt, p.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM saved_playlist_items i WHERE i.playlist_id = p.id) AS trackCount,
            (SELECT COALESCE(SUM(duration_sec), 0) FROM saved_playlist_items i WHERE i.playlist_id = p.id) AS totalDurationSec,
            (SELECT COUNT(*) FROM saved_playlist_items i WHERE i.playlist_id = p.id AND i.status = 'pending') AS pendingCount,
            (SELECT COUNT(*) FROM saved_playlist_items i WHERE i.playlist_id = p.id AND i.status IN ('doubtful', 'unresolved')) AS doubtfulCount,
            (SELECT thumbnail FROM saved_playlist_items i WHERE i.playlist_id = p.id AND i.thumbnail IS NOT NULL ORDER BY position LIMIT 1) AS thumbnail
     FROM saved_playlists p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`,
  );
  const listPlaylists = db.prepare('SELECT id FROM saved_playlists ORDER BY updated_at DESC, id DESC');
  const getItems = db.prepare(
    `SELECT id, url, title, channel, duration_sec AS durationSec, thumbnail, status,
            source_artist AS sourceArtist, source_title AS sourceTitle
     FROM saved_playlist_items WHERE playlist_id = ? ORDER BY position, id`,
  );
  const deletePlaylist = db.prepare('DELETE FROM saved_playlists WHERE id = ?');

  type PlaylistRow = { id: number; createdById: number | null; [key: string]: unknown };
  const summarize = (id: number, user: { id: number; role: string }) => {
    const row = getPlaylist.get(id) as PlaylistRow | undefined;
    if (!row) return null;
    const { createdById, ...rest } = row;
    return { ...rest, canDelete: user.role === 'admin' || createdById === user.id };
  };

  const storeTracks = (playlistId: number, imported: ImportedPlaylist) => {
    const now = Date.now();
    imported.tracks.forEach((t, i) =>
      insertItem.run(playlistId, i, t.url, t.title, t.channel, t.durationSec, t.thumbnail, now),
    );
  };

  /** Runs an import with a concurrency cap; resolves to a status/payload pair. */
  async function runImport(url: unknown, force = false) {
    if (!canonicalPlaylistUrl(url)) return { status: 400 as const, error: 'Not a YouTube playlist link' };
    if (activeImports >= MAX_CONCURRENT_IMPORTS) return { status: 429 as const, error: 'Too many imports in progress' };
    activeImports++;
    try {
      const playlist = await importYouTubePlaylist(config, url, { force });
      if (!playlist) return { status: 502 as const, error: 'Could not import the playlist' };
      if (playlist.tracks.length === 0) return { status: 422 as const, error: 'The playlist has no playable tracks' };
      return { status: 200 as const, playlist };
    } finally {
      activeImports--;
    }
  }

  /** Preview of a YouTube playlist link (tracks with title, channel, duration, thumbnail). */
  app.get<{ Querystring: { url: string } }>(
    '/api/media/playlist-info',
    {
      onRequest: auth,
      schema: {
        querystring: {
          type: 'object',
          required: ['url'],
          properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      const result = await runImport(request.query.url);
      if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
      return result.playlist;
    },
  );

  /**
   * Refresh for Spotify/pasted lists. Tracks already resolved (including manual
   * choices) keep their YouTube match; new ones become pending; ones gone from
   * the source are dropped; unresolved ones are retried. `fresh` = null keeps the list as is.
   */
  const mergeTracks = db.transaction((playlistId: number, fresh: SpotifyTrack[] | null) => {
    const now = Date.now();
    const key = (artist: string | null, title: string | null) => `${(artist ?? '').toLowerCase()}|${(title ?? '').toLowerCase()}`;
    const rows = db
      .prepare('SELECT id, status, source_artist AS artist, source_title AS title FROM saved_playlist_items WHERE playlist_id = ? ORDER BY position, id')
      .all(playlistId) as Array<{ id: number; status: string; artist: string | null; title: string | null }>;
    if (fresh) {
      const pool = new Map<string, number[]>();
      for (const r of rows) pool.set(key(r.artist, r.title), [...(pool.get(key(r.artist, r.title)) ?? []), r.id]);
      const keep = new Set<number>();
      fresh.forEach((t, i) => {
        const id = pool.get(key(t.artist || null, t.title))?.shift();
        if (id !== undefined) {
          keep.add(id);
          db.prepare('UPDATE saved_playlist_items SET position = ? WHERE id = ?').run(i, id);
        } else {
          insertPending.run(playlistId, i, t.artist ? `${t.artist} - ${t.title}` : t.title, t.artist || null, t.title, t.durationSec, now);
        }
      });
      // Tracks added by hand (no Spotify title) are not part of the source: keep them, after the rest.
      let tail = fresh.length;
      for (const r of rows) {
        if (keep.has(r.id)) continue;
        if (r.title === null) db.prepare('UPDATE saved_playlist_items SET position = ? WHERE id = ?').run(tail++, r.id);
        else db.prepare('DELETE FROM saved_playlist_items WHERE id = ?').run(r.id);
      }
    }
    db.prepare("UPDATE saved_playlist_items SET status = 'pending' WHERE playlist_id = ? AND status = 'unresolved'").run(playlistId);
    db.prepare('UPDATE saved_playlists SET updated_at = ? WHERE id = ?').run(now, playlistId);
  });

  const spotifyFailure = (err: unknown) => {
    if (err instanceof SpotifyError) {
      const status = err.code === 'invalid_url' ? 400 : err.code === 'private_or_missing' ? 404 : err.code === 'empty' ? 422 : 502;
      return { status, error: err.message, code: err.code };
    }
    throw err;
  };

  /** Stores tracks as pending and lets the background resolver find them on YouTube. */
  const savePending = db.transaction(
    (user: { id: number }, name: string, source: 'spotify' | 'paste', sourceUrl: string, tracks: SpotifyTrack[]) => {
      const now = Date.now();
      const id = Number(insertPlaylist.run(name, source, sourceUrl, user.id, now, now).lastInsertRowid);
      tracks.forEach((t, i) =>
        insertPending.run(id, i, t.artist ? `${t.artist} - ${t.title}` : t.title, t.artist || null, t.title, t.durationSec, now),
      );
      return id;
    },
  );

  const checkCapacity = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }) =>
    (countPlaylists.get() as { n: number }).n >= MAX_SAVED_PLAYLISTS
      ? reply.code(409).send({ error: 'Too many saved playlists' })
      : null;

  /** Preview of a public Spotify list read from its embed page (title, artist, duration; no YouTube search yet). */
  app.get<{ Querystring: { url: string } }>(
    '/api/media/spotify-info',
    {
      onRequest: auth,
      schema: {
        querystring: {
          type: 'object',
          required: ['url'],
          properties: { url: { type: 'string', minLength: 1, maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      try {
        const list = await fetchSpotifyList(request.query.url);
        return { source: 'spotify', sourceUrl: list.sourceUrl, title: list.name, tracks: list.tracks };
      } catch (err) {
        const f = spotifyFailure(err);
        return reply.code(f.status).send({ error: f.error, code: f.code });
      }
    },
  );

  /** Saves a list typed/pasted by the user: one `artista - título` per line, or simple CSV. */
  app.post<{ Body: { name: string; text: string } }>(
    '/api/playlists/paste',
    {
      onRequest: auth,
      bodyLimit: 128 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'text'],
          properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 100_000 } },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      const name = request.body.name.trim();
      if (!name) return reply.code(400).send({ error: 'Falta el nombre de la lista' });
      let tracks;
      try {
        tracks = parseTrackLines(request.body.text);
      } catch (err) {
        if (err instanceof PasteError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      const full = checkCapacity(reply);
      if (full) return full;
      const id = savePending(user, name, 'paste', `paste:${randomUUID()}`, tracks);
      resolver.kick();
      return reply.code(201).send({ ...summarize(id, user), tracks: getItems.all(id) });
    },
  );

  /** Manual correction: the user picked another YouTube video; refresh never overwrites it. */
  app.put<{
    Params: { id: number; itemId: number };
    Body: { url: string; title?: string; channel?: string | null; durationSec?: number | null; thumbnail?: string | null };
  }>(
    '/api/playlists/:id/items/:itemId',
    {
      onRequest: auth,
      schema: {
        params: {
          type: 'object',
          required: ['id', 'itemId'],
          properties: { id: { type: 'integer', minimum: 1 }, itemId: { type: 'integer', minimum: 1 } },
        },
        body: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', maxLength: 2048 },
            title: { type: 'string', maxLength: 200 },
            channel: { type: ['string', 'null'], maxLength: 200 },
            durationSec: { type: ['integer', 'null'], minimum: 0 },
            thumbnail: { type: ['string', 'null'], maxLength: 2048 },
          },
        },
      },
    },
    async (request, reply) => {
      const { id, itemId } = request.params;
      const videoId = youTubeVideoId(request.body.url);
      if (!videoId) return reply.code(400).send({ error: 'Debe ser un vídeo de YouTube' });
      const thumb = request.body.thumbnail;
      const info = db
        .prepare('UPDATE saved_playlist_items SET url = ?, title = ?, channel = ?, duration_sec = ?, thumbnail = ?, status = ? WHERE id = ? AND playlist_id = ?')
        .run(
          `https://www.youtube.com/watch?v=${videoId}`,
          request.body.title?.trim() || `https://www.youtube.com/watch?v=${videoId}`,
          request.body.channel ?? null,
          request.body.durationSec ?? null,
          thumb && isSafeThumbnailUrl(thumb) ? thumb : `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
          'manual',
          itemId,
          id,
        );
      if (info.changes === 0) return reply.code(404).send({ error: 'Track not found' });
      touchPlaylist.run((getPlaylist.get(id) as { name: string }).name, Date.now(), id);
      return { ...summarize(id, request.user!), tracks: getItems.all(id) };
    },
  );

  const trackSchema = {
    type: 'object',
    required: ['url'],
    properties: {
      url: { type: 'string', minLength: 1, maxLength: 2048 },
      title: { type: 'string', maxLength: 300 },
    },
  } as const;
  const maxPosition = db.prepare('SELECT COALESCE(MAX(position), -1) AS p FROM saved_playlist_items WHERE playlist_id = ?');
  const insertAdded = db.prepare(
    "INSERT INTO saved_playlist_items (playlist_id, position, url, title, thumbnail, status, created_at) VALUES (?, ?, ?, ?, ?, 'added', ?)",
  );
  /** Only links the shared playlist accepts are stored (validateSharedMediaUrl); YouTube videos get their usual thumbnail. */
  const addedTrack = (t: { url: string; title?: string }) => {
    const url = t.url.trim();
    if (!validateSharedMediaUrl(url)) return null;
    const videoId = youTubeVideoId(url);
    return {
      url,
      title: t.title?.trim().slice(0, 200) || url,
      thumbnail: videoId ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg` : null,
    };
  };

  /** Saves the current shared queue as a new list (stored like a pasted list: refresh never replaces it). */
  app.post<{ Body: { name: string; tracks: Array<{ url: string; title?: string }> } }>(
    '/api/playlists/queue',
    {
      onRequest: auth,
      bodyLimit: 1024 * 1024,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'tracks'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 120 },
            tracks: { type: 'array', minItems: 1, maxItems: 2000, items: trackSchema },
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      const name = request.body.name.trim();
      if (!name) return reply.code(400).send({ error: 'Falta el nombre de la lista' });
      const tracks = request.body.tracks.map(addedTrack).filter((t): t is NonNullable<typeof t> => t !== null);
      if (tracks.length === 0) return reply.code(400).send({ error: 'La cola no tiene enlaces válidos' });
      const full = checkCapacity(reply);
      if (full) return full;
      const save = db.transaction(() => {
        const now = Date.now();
        const id = Number(insertPlaylist.run(name, 'paste', `queue:${randomUUID()}`, user.id, now, now).lastInsertRowid);
        tracks.forEach((t, i) => insertAdded.run(id, i, t.url, t.title, t.thumbnail, now));
        return id;
      });
      const id = save();
      return reply.code(201).send({ ...summarize(id, user), tracks: getItems.all(id) });
    },
  );

  /** Appends one song (e.g. from the queue) to a saved list. */
  app.post<{ Params: { id: number }; Body: { url: string; title?: string } }>(
    '/api/playlists/:id/items',
    {
      onRequest: auth,
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
        body: trackSchema,
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const row = getPlaylist.get(id) as { name: string } | undefined;
      if (!row) return reply.code(404).send({ error: 'Playlist not found' });
      const track = addedTrack(request.body);
      if (!track) return reply.code(400).send({ error: 'Enlace no válido' });
      const now = Date.now();
      db.transaction(() => {
        const { p } = maxPosition.get(id) as { p: number };
        insertAdded.run(id, p + 1, track.url, track.title, track.thumbnail, now);
        touchPlaylist.run(row.name, now, id);
      })();
      return reply.code(201).send({ ...summarize(id, request.user!), tracks: getItems.all(id) });
    },
  );

  app.get('/api/playlists', { onRequest: auth }, async (request) => {
    const user = request.user!;
    const ids = listPlaylists.all() as Array<{ id: number }>;
    return { playlists: ids.map(({ id }) => summarize(id, user)) };
  });

  const idParams = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'integer', minimum: 1 } },
  } as const;

  app.get<{ Params: { id: number } }>(
    '/api/playlists/:id',
    { onRequest: auth, schema: { params: idParams } },
    async (request, reply) => {
      const summary = summarize(request.params.id, request.user!);
      if (!summary) return reply.code(404).send({ error: 'Playlist not found' });
      return { ...summary, tracks: getItems.all(request.params.id) };
    },
  );

  /** Imports a YouTube playlist link and stores its tracks locally. */
  app.post<{ Body: { url: string; name?: string } }>(
    '/api/playlists',
    {
      onRequest: auth,
      schema: {
        body: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', minLength: 1, maxLength: 2048 },
            name: { type: 'string', maxLength: 120 },
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      if (parseSpotifyUrl(request.body.url)) {
        let list;
        try {
          list = await fetchSpotifyList(request.body.url);
        } catch (err) {
          const f = spotifyFailure(err);
          return reply.code(f.status).send({ error: f.error, code: f.code });
        }
        const dup = findBySource.get(list.sourceUrl) as { id: number } | undefined;
        if (dup) return reply.code(409).send({ error: 'Esta playlist ya está guardada', id: dup.id });
        const full = checkCapacity(reply);
        if (full) return full;
        const id = savePending(user, request.body.name?.trim() || list.name, 'spotify', list.sourceUrl, list.tracks);
        resolver.kick();
        return reply.code(201).send({ ...summarize(id, user), tracks: getItems.all(id) });
      }
      const sourceUrl = canonicalPlaylistUrl(request.body.url);
      if (!sourceUrl) return reply.code(400).send({ error: 'Enlace no válido: usa una playlist de YouTube o una lista/álbum público de Spotify' });
      const existing = findBySource.get(sourceUrl) as { id: number } | undefined;
      if (existing) {
        return reply.code(409).send({ error: 'Esta playlist ya está guardada', id: existing.id });
      }
      if ((countPlaylists.get() as { n: number }).n >= MAX_SAVED_PLAYLISTS) {
        return reply.code(409).send({ error: 'Too many saved playlists' });
      }
      const result = await runImport(request.body.url);
      if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
      const imported = result.playlist;
      const name = request.body.name?.trim() || imported.title;
      const save = db.transaction(() => {
        // Re-check inside the transaction: two imports of the same list may overlap.
        if (findBySource.get(sourceUrl)) return null;
        const now = Date.now();
        const id = Number(insertPlaylist.run(name, 'youtube', sourceUrl, user.id, now, now).lastInsertRowid);
        storeTracks(id, imported);
        return id;
      });
      const id = save();
      if (id === null) return reply.code(409).send({ error: 'Esta playlist ya está guardada' });
      return reply.code(201).send({ ...summarize(id, user), tracks: getItems.all(id) });
    },
  );

  /** Re-imports the list from YouTube on demand and replaces the stored tracks. */
  app.post<{ Params: { id: number } }>(
    '/api/playlists/:id/refresh',
    { onRequest: auth, schema: { params: idParams } },
    async (request, reply) => {
      const user = request.user!;
      const row = db.prepare('SELECT id, name, source, source_url AS sourceUrl FROM saved_playlists WHERE id = ?').get(request.params.id) as
        | { id: number; name: string; source: string; sourceUrl: string }
        | undefined;
      if (!row) return reply.code(404).send({ error: 'Playlist not found' });
      if (row.source !== 'youtube') {
        // Spotify: re-read the list and merge. Pasted: just retry what found no match.
        let fresh: SpotifyTrack[] | null = null;
        if (row.source === 'spotify') {
          try {
            fresh = (await fetchSpotifyList(row.sourceUrl, { force: true })).tracks;
          } catch (err) {
            const f = spotifyFailure(err);
            return reply.code(f.status).send({ error: f.error, code: f.code });
          }
        }
        mergeTracks(row.id, fresh);
        resolver.kick();
        return { ...summarize(row.id, user), tracks: getItems.all(row.id) };
      }
      const result = await runImport(row.sourceUrl, true);
      if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
      const replace = db.transaction(() => {
        // Tracks added by hand (status 'added') survive the re-import, after the imported ones.
        db.prepare("DELETE FROM saved_playlist_items WHERE playlist_id = ? AND status != 'added'").run(row.id);
        const added = db
          .prepare('SELECT id FROM saved_playlist_items WHERE playlist_id = ? ORDER BY position, id')
          .all(row.id) as Array<{ id: number }>;
        storeTracks(row.id, result.playlist);
        added.forEach((a, i) =>
          db.prepare('UPDATE saved_playlist_items SET position = ? WHERE id = ?').run(result.playlist.tracks.length + i, a.id),
        );
        touchPlaylist.run(row.name, Date.now(), row.id);
      });
      replace();
      return { ...summarize(row.id, user), tracks: getItems.all(row.id) };
    },
  );

  app.delete<{ Params: { id: number } }>(
    '/api/playlists/:id',
    { onRequest: auth, schema: { params: idParams } },
    async (request, reply) => {
      const user = request.user!;
      const row = getPlaylist.get(request.params.id) as PlaylistRow | undefined;
      if (!row) return reply.code(404).send({ error: 'Playlist not found' });
      if (user.role !== 'admin' && row.createdById !== user.id) {
        return reply.code(403).send({ error: 'Only the creator or an admin can delete this playlist' });
      }
      deletePlaylist.run(row.id);
      return reply.code(204).send();
    },
  );
}
