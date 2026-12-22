import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { createStickerVideoService, VideoStickerError, type StickerVideoService, type VideoClip } from '../stickerVideo.js';
import { isSafeServerFetchUrl, validateMediaUrl } from '../urls.js';

const toJson = (clip: VideoClip) => ({
  image: clip.image.toString('base64'),
  sound: clip.sound ? clip.sound.toString('base64') : null,
  durationMs: clip.durationMs,
  width: clip.width,
  height: clip.height,
});

/**
 * Stickers from a video (an upload, or a stretch of a link). The server only converts: it answers
 * with the animated WebP and its Ogg/Opus sound, and the client saves them through the usual
 * personal sticker routes (same limits, cooldown and rollback as a sticker made from an image).
 */
export function registerStickerVideoRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
  service: StickerVideoService = createStickerVideoService(config),
): void {
  const auth = requireAuth(db, config);

  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown, log: { error: (o: object, m: string) => void }) => {
    if (err instanceof VideoStickerError) return reply.code(err.status).send({ error: err.message });
    log.error({ err }, 'video sticker failed');
    return reply.code(500).send({ error: 'Conversion failed' });
  };

  app.get('/api/stickers/video', { preHandler: auth }, async () => ({
    available: await service.available(),
    maxSec: config.stickerVideoMaxSec,
    maxUploadBytes: config.stickerVideoMaxUploadBytes,
  }));

  app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: config.stickerVideoMaxUploadBytes }, (_req, body, done) => done(null, body));
    scope.post<{ Querystring: { start?: string; end?: string; crop?: string } }>(
      '/api/stickers/video/upload',
      {
        preHandler: auth,
        bodyLimit: config.stickerVideoMaxUploadBytes,
        schema: { querystring: { type: 'object', properties: { start: { type: 'string', maxLength: 16 }, end: { type: 'string', maxLength: 16 }, crop: { type: 'string', maxLength: 64 } } } },
      },
      async (request, reply) => {
        try {
          const body = request.body;
          if (!Buffer.isBuffer(body)) throw new VideoStickerError(415, 'Send the video as a raw request body');
          return toJson(await service.fromUpload(request.user!.id, body, request.query.start, request.query.end, request.query.crop));
        } catch (err) {
          return fail(reply, err, request.log);
        }
      },
    );
  });

  app.post<{ Body: { url?: unknown; start?: unknown; end?: unknown; crop?: unknown } }>(
    '/api/stickers/video/link',
    { preHandler: auth, schema: { body: { type: 'object', required: ['url', 'start', 'end'] } } },
    async (request, reply) => {
      try {
        const url = validateMediaUrl(request.body.url);
        if (!url || !(await isSafeServerFetchUrl(url))) throw new VideoStickerError(400, 'Invalid URL');
        return toJson(await service.fromUrl(request.user!.id, url.href, request.body.start, request.body.end, request.body.crop));
      } catch (err) {
        return fail(reply, err, request.log);
      }
    },
  );
}
