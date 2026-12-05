import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';

export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function resolveUploadsDir(config: AppConfig): string {
  if (config.dbPath === ':memory:' && config.uploadsDir === '/data/uploads') {
    return join(tmpdir(), 'discord2-test-uploads');
  }
  return config.uploadsDir;
}

/** Deletes expired upload files from disk and their metadata rows from SQLite. */
export function cleanupExpiredUploads(db: DB, now = Date.now()): number {
  const expired = db
    .prepare('SELECT id, file_path AS filePath FROM chat_uploads WHERE expires_at <= ?')
    .all(now) as Array<{ id: string; filePath: string }>;
  if (expired.length === 0) return 0;

  const del = db.prepare('DELETE FROM chat_uploads WHERE id = ?');
  for (const row of expired) {
    try {
      rmSync(row.filePath, { force: true });
    } catch {
      // Ignore missing files
    }
    del.run(row.id);
  }
  return expired.length;
}

/** Registers authenticated chat image upload & serving routes with 24h auto-expiration. */
export function registerUploadRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  const uploadsDir = resolveUploadsDir(config);
  mkdirSync(uploadsDir, { recursive: true });

  const insertUpload = db.prepare(
    'INSERT INTO chat_uploads (id, mime_type, file_path, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const findUpload = db.prepare(
    'SELECT id, mime_type AS mimeType, file_path AS filePath, expires_at AS expiresAt FROM chat_uploads WHERE id = ?',
  );
  const deleteUpload = db.prepare('DELETE FROM chat_uploads WHERE id = ?');

  cleanupExpiredUploads(db);
  const cleanupTimer = setInterval(() => cleanupExpiredUploads(db), CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();
  app.addHook('onClose', async () => {
    clearInterval(cleanupTimer);
  });

  app.post<{ Body: { dataUrl?: string } }>(
    '/api/uploads',
    {
      preHandler: auth,
      schema: {
        body: {
          type: 'object',
          required: ['dataUrl'],
          properties: {
            dataUrl: { type: 'string', maxLength: 6 * 1024 * 1024 },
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
      const ext = EXT_BY_MIME[mimeType];
      const buffer = Buffer.from(match[2]!, 'base64');
      if (buffer.length === 0 || buffer.length > MAX_UPLOAD_BYTES) {
        return reply.code(400).send({ error: 'Image must be under 4 MB' });
      }

      const id = randomUUID();
      const filePath = join(uploadsDir, `${id}.${ext}`);
      const now = Date.now();
      const expiresAt = now + UPLOAD_TTL_MS;

      mkdirSync(uploadsDir, { recursive: true });
      writeFileSync(filePath, buffer);
      insertUpload.run(id, mimeType, filePath, request.user!.id, now, expiresAt);

      return reply.code(201).send({
        url: `/api/uploads/${id}`,
        expiresAt,
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/uploads/:id',
    { preHandler: auth },
    async (request, reply) => {
      const id = request.params.id;
      if (!/^[a-f0-9-]{8,64}$/i.test(id)) {
        return reply.code(404).send({ error: 'Upload not found' });
      }
      const row = findUpload.get(id) as
        | { id: string; mimeType: string; filePath: string; expiresAt: number }
        | undefined;
      if (!row) {
        return reply.code(404).send({ error: 'Upload not found or expired' });
      }
      if (row.expiresAt <= Date.now() || !existsSync(row.filePath)) {
        try {
          rmSync(row.filePath, { force: true });
        } catch {
          // ignore
        }
        deleteUpload.run(row.id);
        return reply.code(404).send({ error: 'Upload expired' });
      }

      return reply
        .header('content-type', row.mimeType)
        .header('cache-control', 'private, max-age=3600')
        .send(createReadStream(row.filePath));
    },
  );
}
