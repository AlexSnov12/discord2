import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { canonicalPlaylistUrl, importYouTubePlaylist } from '../playlistImport.js';

const MAX_CONCURRENT_IMPORTS = 3;

export function registerPlaylistRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  let activeImports = 0;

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
}
