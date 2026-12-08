import { createReadStream, existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { FILE_ID_PATTERN, sniffWhiteboardImage, type Whiteboard } from '../whiteboard.js';

/**
 * Whiteboard images: `PUT /api/whiteboard/files/:id` stores the raw image bytes under the
 * Excalidraw file id (idempotent, so every viewer may retry safely) and
 * `GET /api/whiteboard/files/:id` serves them back. The type is decided by the bytes, the
 * size by WHITEBOARD_MAX_IMAGE_BYTES and the count by WHITEBOARD_MAX_IMAGES.
 */
export function registerWhiteboardRoutes(app: FastifyInstance, db: DB, config: AppConfig, board: Whiteboard): void {
  const auth = requireAuth(db, config);
  const maxBytes = board.options.maxImageBytes;

  app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: maxBytes }, (_req, body, done) => done(null, body));

    scope.put<{ Params: { id: string } }>(
      '/api/whiteboard/files/:id',
      { preHandler: auth, bodyLimit: maxBytes },
      async (request, reply) => {
        const { id } = request.params;
        if (!FILE_ID_PATTERN.test(id)) return reply.code(400).send({ error: 'Invalid file id' });
        if (board.hasFile(id)) return reply.code(200).send({ id, url: `/api/whiteboard/files/${id}` });
        const body = request.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          return reply.code(400).send({ error: 'Send the image as the raw request body' });
        }
        const mime = sniffWhiteboardImage(body);
        if (!mime) return reply.code(415).send({ error: 'Only PNG, JPG, WebP or GIF images are supported' });
        if (board.fileCount() >= board.options.maxImages) {
          return reply.code(409).send({ error: `The whiteboard already holds ${board.options.maxImages} images` });
        }
        board.saveFile(id, body, mime, request.user!.id);
        return reply.code(201).send({ id, url: `/api/whiteboard/files/${id}` });
      },
    );
  });

  app.get<{ Params: { id: string } }>('/api/whiteboard/files/:id', { preHandler: auth }, async (request, reply) => {
    const { id } = request.params;
    const found = FILE_ID_PATTERN.test(id) ? board.filePath(id) : null;
    if (!found || !existsSync(found.path)) return reply.code(404).send({ error: 'Image not found' });
    return reply
      .header('content-type', found.mime)
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .send(createReadStream(found.path));
  });

  app.get('/api/whiteboard/limits', { preHandler: auth }, async () => ({
    maxImageBytes: board.options.maxImageBytes,
    maxImages: board.options.maxImages,
    maxElements: board.options.maxElements,
  }));
}
