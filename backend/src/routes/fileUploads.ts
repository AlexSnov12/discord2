import { randomUUID } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import type { FastifyInstance, onRequestAsyncHookHandler } from 'fastify';
import type { AppConfig } from '../config.js';
import {
  FileHttpError,
  sendUploadError,
  writeLimited,
  type StoredUpload,
  type UploadQuery,
  type UploadTarget,
} from './uploadIo.js';
import type { UploadSpace } from './uploadSpace.js';

/**
 * Size of each part. Small enough for Cloudflare's limits (100 MB per request on the free plan and 100 s to answer)
 * even on a slow uplink: 8 MiB at 1 Mbit/s takes about a minute.
 */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
/** An upload nobody touched for this long is dropped (and its `.part` deleted). */
export const UPLOAD_IDLE_MS = 30 * 60_000;
/** Uploads in progress per user. */
export const UPLOADS_PER_USER = 4;
/** How often abandoned uploads (and orphan `.part` files) are swept, besides when another upload starts. */
export const UPLOAD_SWEEP_INTERVAL_MS = 5 * 60_000;
const UPLOAD_ID_PATTERN = /^[a-f0-9-]{36}$/i;

interface PendingUpload {
  userId: number;
  target: UploadTarget;
  size: number;
  received: number;
  mimeType: string;
  touchedAt: number;
  /** A part is being written: parts go one after another. */
  busy: boolean;
}

export interface ChunkedUploadDeps {
  planUpload: (query: UploadQuery) => UploadTarget;
  finishUpload: (target: UploadTarget, size: number, mimeType: string, userId: number) => StoredUpload;
  querySchema: object;
  /** Quota and free space (uploadSpace.ts). */
  space: UploadSpace;
  /** Deletes stale `.part` files nobody tracks any more (after a crash); called by the periodic sweep. */
  sweepOrphans?: () => void;
}

/**
 * Upload in parts, for files bigger than one request may carry through a CDN:
 *
 *  1. `POST /api/files/uploads?name=…&folder=…|channelId=…&size=N` (header `X-Upload-Type`: the file's type)
 *     → `{ uploadId, chunkBytes }`. Checks the size against MAX_FILE_BYTES, the user's quota and the free space
 *     (413 / 507) before anything is sent. The `.part` lives in the staging folder; the destination folder is
 *     only created on `complete`.
 *  2. `PUT /api/files/uploads/:id?offset=N` with the raw bytes of the next part (at most `chunkBytes`), in order.
 *     → `{ received }`. A part sent twice or out of order gets 409 with the current `received`, to resume.
 *  3. `POST /api/files/uploads/:id/complete` → 201 with the same body as `POST /api/files`.
 *  `DELETE /api/files/uploads/:id` cancels. Only the user who started an upload can touch it.
 *
 * Pending uploads live in memory: a backend restart drops them (the web app then starts again). Abandoned ones are
 * swept every UPLOAD_SWEEP_INTERVAL_MS, and `.part` files left by a crash on start (files.ts) and by the same sweep.
 */
export function registerChunkedUploadRoutes(
  scope: FastifyInstance,
  config: AppConfig,
  auth: onRequestAsyncHookHandler,
  deps: ChunkedUploadDeps,
  now: () => number = Date.now,
): void {
  const pending = new Map<string, PendingUpload>();

  const drop = (id: string) => {
    const upload = pending.get(id);
    if (!upload) return;
    pending.delete(id);
    deps.space.release(id);
    rmSync(upload.target.partPath, { force: true });
  };
  const sweep = () => {
    const limit = now() - UPLOAD_IDLE_MS;
    for (const [id, upload] of pending) if (!upload.busy && upload.touchedAt < limit) drop(id);
  };
  const timer = setInterval(() => {
    sweep();
    try {
      deps.sweepOrphans?.();
    } catch (err) {
      scope.log.warn({ err }, 'could not sweep unfinished uploads');
    }
  }, UPLOAD_SWEEP_INTERVAL_MS);
  timer.unref();
  const own = (id: string, userId: number): PendingUpload => {
    const upload = UPLOAD_ID_PATTERN.test(id) ? pending.get(id) : undefined;
    if (!upload || upload.userId !== userId) throw new FileHttpError(404, 'Upload not found');
    return upload;
  };
  scope.addHook('onClose', async () => {
    clearInterval(timer);
    for (const id of [...pending.keys()]) drop(id);
  });

  scope.post<{ Querystring: UploadQuery & { size?: string } }>(
    '/api/files/uploads',
    {
      onRequest: auth,
      schema: {
        querystring: {
          ...deps.querySchema,
          properties: {
            ...(deps.querySchema as { properties: object }).properties,
            size: { type: 'string', pattern: '^[0-9]{1,15}$' },
          },
          required: ['size'],
        },
      },
    },
    async (request, reply) => {
      try {
        sweep();
        const size = Number(request.query.size);
        if (size <= 0) throw new FileHttpError(400, 'Empty files are not allowed');
        if (size > config.maxFileBytes) throw new FileHttpError(413, `File exceeds the ${config.maxFileBytes} byte limit`);
        const userId = request.user!.id;
        const mine = [...pending.values()].filter((u) => u.userId === userId).length;
        if (mine >= UPLOADS_PER_USER) throw new FileHttpError(429, 'Too many uploads in progress');
        const target = deps.planUpload(request.query);
        deps.space.room(userId, target.root, size);
        closeSync(openSync(target.partPath, 'wx', 0o640));
        const uploadId = randomUUID();
        deps.space.reserve(uploadId, userId, size);
        pending.set(uploadId, {
          userId,
          target,
          size,
          received: 0,
          mimeType: String(request.headers['x-upload-type'] ?? ''),
          touchedAt: now(),
          busy: false,
        });
        return reply.code(201).send({ uploadId, chunkBytes: UPLOAD_CHUNK_BYTES });
      } catch (err) {
        return sendUploadError(request, reply, err);
      }
    },
  );

  scope.put<{ Params: { id: string }; Querystring: { offset?: string } }>(
    '/api/files/uploads/:id',
    {
      onRequest: auth,
      schema: {
        querystring: { type: 'object', required: ['offset'], properties: { offset: { type: 'string', pattern: '^[0-9]{1,15}$' } } },
      },
    },
    async (request, reply) => {
      let upload: PendingUpload | null = null;
      try {
        upload = own(request.params.id, request.user!.id);
        const offset = Number(request.query.offset);
        if (upload.busy || offset !== upload.received) {
          return reply.code(409).send({ error: 'Unexpected offset', received: upload.received });
        }
        const body = request.body as NodeJS.ReadableStream | undefined;
        if (!body || typeof (body as { pipe?: unknown }).pipe !== 'function') {
          throw new FileHttpError(415, 'Send the part as a raw request body');
        }
        const room = Math.min(UPLOAD_CHUNK_BYTES, upload.size - upload.received);
        const declared = Number(request.headers['content-length']);
        if (Number.isFinite(declared) && declared > room) {
          reply.header('connection', 'close');
          throw new FileHttpError(413, `Part exceeds ${room} bytes`);
        }
        upload.busy = true;
        const written = await writeLimited(body, upload.target.partPath, 'a', room);
        upload.received += written;
        upload.touchedAt = now();
        deps.space.wrote(request.params.id, upload.received);
        return { received: upload.received };
      } catch (err) {
        // A part cut half-way leaves the file in an unknown state: the upload starts again.
        if (upload && !(err instanceof FileHttpError && err.status === 404)) drop(request.params.id);
        return sendUploadError(request, reply, err);
      } finally {
        if (upload) upload.busy = false;
      }
    },
  );

  scope.post<{ Params: { id: string } }>('/api/files/uploads/:id/complete', { onRequest: auth }, async (request, reply) => {
    try {
      const upload = own(request.params.id, request.user!.id);
      if (upload.busy || upload.received !== upload.size) {
        return reply.code(409).send({ error: 'Upload incomplete', received: upload.received, size: upload.size });
      }
      pending.delete(request.params.id);
      deps.space.release(request.params.id);
      try {
        return reply.code(201).send(deps.finishUpload(upload.target, upload.size, upload.mimeType, upload.userId));
      } catch (err) {
        rmSync(upload.target.partPath, { force: true });
        throw err;
      }
    } catch (err) {
      return sendUploadError(request, reply, err);
    }
  });

  scope.delete<{ Params: { id: string } }>('/api/files/uploads/:id', { onRequest: auth }, async (request, reply) => {
    try {
      own(request.params.id, request.user!.id);
      drop(request.params.id);
      return reply.code(204).send();
    } catch (err) {
      return sendUploadError(request, reply, err);
    }
  });
}
