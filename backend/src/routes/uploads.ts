import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { isInside, resolveFilesDir, saveBufferToFiles } from './files.js';

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * Authenticated chat image upload & serving. Images never expire: new ones are stored
 * permanently in the files directory (see files.ts); rows in the legacy `chat_uploads`
 * table (old 24 h storage) are still readable but are no longer cleaned up.
 */
export function registerUploadRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);

  const findLegacy = db.prepare('SELECT mime_type AS mimeType, file_path AS filePath FROM chat_uploads WHERE id = ?');
  const findStored = db.prepare(
    'SELECT mime_type AS mimeType, stored_path AS storedPath FROM chat_files WHERE id = ?',
  );

  app.post<{ Body: { dataUrl?: string; channelId?: number } }>(
    '/api/uploads',
    {
      onRequest: auth,
      schema: {
        body: {
          type: 'object',
          required: ['dataUrl'],
          properties: {
            dataUrl: { type: 'string', maxLength: 6 * 1024 * 1024 },
            channelId: { type: 'integer' },
          },
        },
      },
    },
    async (request, reply) => {
      const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(
        request.body.dataUrl ?? '',
      );
      if (!match) {
        return reply.code(400).send({ error: 'Only PNG, JPG, WebP, or GIF images are supported' });
      }
      const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1]!;
      const buffer = Buffer.from(match[2]!, 'base64');
      if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
        return reply.code(400).send({ error: 'Image must be under 4 MB' });
      }

      const { id } = saveBufferToFiles(db, config, {
        buffer,
        name: `imagen.${EXT_BY_MIME[mimeType]}`,
        mimeType,
        channelId: request.body.channelId,
        userId: request.user!.id,
      });
      return reply.code(201).send({ url: `/api/uploads/${id}` });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/uploads/:id',
    { onRequest: auth },
    async (request, reply) => {
      const id = request.params.id;
      if (!/^[a-f0-9-]{8,64}$/i.test(id)) {
        return reply.code(404).send({ error: 'Upload not found' });
      }

      let path: string | null = null;
      let mimeType = '';
      const legacy = findLegacy.get(id) as { mimeType: string; filePath: string } | undefined;
      if (legacy) {
        path = legacy.filePath;
        mimeType = legacy.mimeType;
      } else {
        const stored = findStored.get(id) as { mimeType: string; storedPath: string } | undefined;
        if (stored && stored.mimeType in EXT_BY_MIME) {
          try {
            const root = realpathSync(resolveFilesDir(config));
            const real = realpathSync(resolve(root, stored.storedPath));
            if (isInside(root, real)) path = real;
          } catch {
            path = null;
          }
          mimeType = stored.mimeType;
        }
      }
      if (!path || !(mimeType in EXT_BY_MIME) || !existsSync(path)) {
        return reply.code(404).send({ error: 'Upload not found' });
      }

      return reply
        .header('content-type', mimeType)
        .header('x-content-type-options', 'nosniff')
        // The type comes from the uploader: even if the bytes are not an image, they can never run as a page.
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, max-age=3600')
        .send(createReadStream(path));
    },
  );
}
