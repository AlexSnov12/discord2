import { createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Common pieces of the chat file uploads (files.ts: one request; fileUploads.ts: in parts). */

/** An upload error with its HTTP status. */
export class FileHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface UploadQuery {
  name?: string;
  folder?: string;
  channelId?: string;
}

/**
 * A file being received: its row id, the files root, where it will go and its temporary (`.part`) path in the
 * staging folder. The destination folder is only created when the upload completes.
 */
export interface UploadTarget {
  id: string;
  root: string;
  originalName: string;
  folder: string;
  folderSegments: string[];
  /** File name on disk inside the destination folder. */
  diskName: string;
  partPath: string;
}

export interface StoredUpload {
  id: string;
  url: string;
  name: string;
  size: number;
  folder: string;
}

/**
 * Streams `body` into `path` (opened with `flags`: `wx` new, `a` append) and returns the bytes written; fails with
 * 413 as soon as they pass `maxBytes`.
 */
export async function writeLimited(body: NodeJS.ReadableStream, path: string, flags: 'wx' | 'a', maxBytes: number): Promise<number> {
  let size = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) cb(new FileHttpError(413, `File exceeds the ${maxBytes} byte limit`));
      else cb(null, chunk);
    },
  });
  await pipeline(body, limiter, createWriteStream(path, { flags, mode: 0o640 }));
  return size;
}

/** Answers a failed upload: its FileHttpError (also when wrapped by a stream), else 500. */
export function sendUploadError(request: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof FileHttpError) return reply.code(err.status).send({ error: err.message });
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof FileHttpError) return reply.code(cause.status).send({ error: cause.message });
  request.log.error({ err }, 'file upload failed');
  return reply.code(500).send({ error: 'Upload failed' });
}

