import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { canonicalPlaylistUrl, importYouTubePlaylist, type ImportedPlaylist } from '../playlistImport.js';

const MAX_CONCURRENT_IMPORTS = 3;
const MAX_SAVED_PLAYLISTS = 100;

export function registerPlaylistRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  let activeImports = 0;

  const insertPlaylist = db.prepare(
    "INSERT INTO saved_playlists (name, source, source_url, created_by, created_at, updated_at) VALUES (?, 'youtube', ?, ?, ?, ?)",
  );
  const insertItem = db.prepare(
    'INSERT INTO saved_playlist_items (playlist_id, position, url, title, channel, duration_sec, thumbnail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const deleteItems = db.prepare('DELETE FROM saved_playlist_items WHERE playlist_id = ?');
  const touchPlaylist = db.prepare('UPDATE saved_playlists SET name = ?, updated_at = ? WHERE id = ?');
  const findBySource = db.prepare('SELECT id FROM saved_playlists WHERE source_url = ?');
  const countPlaylists = db.prepare('SELECT COUNT(*) AS n FROM saved_playlists');
  const getPlaylist = db.prepare(
    `SELECT p.id, p.name, p.source, p.source_url AS sourceUrl, p.created_by AS createdById, u.username AS createdBy,
            p.created_at AS createdAt, p.updated_at AS updatedAt,
            (SELECT COUNT(*) FROM saved_playlist_items i WHERE i.playlist_id = p.id) AS trackCount,
            (SELECT COALESCE(SUM(duration_sec), 0) FROM saved_playlist_items i WHERE i.playlist_id = p.id) AS totalDurationSec,
            (SELECT thumbnail FROM saved_playlist_items i WHERE i.playlist_id = p.id ORDER BY position LIMIT 1) AS thumbnail
     FROM saved_playlists p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`,
  );
  const listPlaylists = db.prepare('SELECT id FROM saved_playlists ORDER BY updated_at DESC, id DESC');
  const getItems = db.prepare(
    `SELECT url, title, channel, duration_sec AS durationSec, thumbnail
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
      preHandler: auth,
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

  app.get('/api/playlists', { preHandler: auth }, async (request) => {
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
    { preHandler: auth, schema: { params: idParams } },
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
      preHandler: auth,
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
      const sourceUrl = canonicalPlaylistUrl(request.body.url);
      if (!sourceUrl) return reply.code(400).send({ error: 'Not a YouTube playlist link' });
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
        const id = Number(insertPlaylist.run(name, sourceUrl, user.id, now, now).lastInsertRowid);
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
    { preHandler: auth, schema: { params: idParams } },
    async (request, reply) => {
      const user = request.user!;
      const row = db.prepare('SELECT id, name, source_url AS sourceUrl FROM saved_playlists WHERE id = ?').get(request.params.id) as
        | { id: number; name: string; sourceUrl: string }
        | undefined;
      if (!row) return reply.code(404).send({ error: 'Playlist not found' });
      const result = await runImport(row.sourceUrl, true);
      if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
      const replace = db.transaction(() => {
        deleteItems.run(row.id);
        storeTracks(row.id, result.playlist);
        touchPlaylist.run(row.name, Date.now(), row.id);
      });
      replace();
      return { ...summarize(row.id, user), tracks: getItems.all(row.id) };
    },
  );

  app.delete<{ Params: { id: number } }>(
    '/api/playlists/:id',
    { preHandler: auth, schema: { params: idParams } },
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
