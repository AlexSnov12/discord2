import { randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { SAFE_INPUT_ARGS, runProcess } from '../stickerVideo.js';
import { UPLOAD_IDLE_MS, registerChunkedUploadRoutes } from './fileUploads.js';
import { FileHttpError, sendUploadError, writeLimited, type StoredUpload, type UploadQuery, type UploadTarget } from './uploadIo.js';
import { STAGING_DIR, UploadSpace, stagingDir, sweepStaleParts } from './uploadSpace.js';

export { FileHttpError } from './uploadIo.js';

const MAX_FOLDER_DEPTH = 3;
const MAX_SEGMENT_LENGTH = 64;
const MAX_NAME_LENGTH = 255;
const MAX_DISK_NAME_LENGTH = 100;
const MAX_LISTED_FOLDERS = 500;
const SEGMENT_PATTERN = /^[\p{L}\p{N}_()-](?:[\p{L}\p{N}_ ().-]*[\p{L}\p{N}_()-])?$/u;
const FILE_ID_PATTERN = /^[a-f0-9-]{8,64}$/i;
const MAX_DEPTH_CHARS = MAX_FOLDER_DEPTH * (MAX_SEGMENT_LENGTH + 1);
const DEFAULT_FOLDER = 'general';

/** Video containers the chat can play inline (served with Range support). */
export const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
};


export function resolveFilesDir(config: AppConfig): string {
  if (config.dbPath === ':memory:' && config.filesDir === '/data/files') {
    return join(tmpdir(), 'discord2-test-files');
  }
  return config.filesDir;
}

/** Validates a user-supplied folder ("a/b/c"). Returns its segments or throws a 400. */
export function parseFolder(raw: string): string[] {
  if (raw.length === 0 || raw.length > MAX_DEPTH_CHARS) {
    throw new FileHttpError(400, 'Invalid folder');
  }
  const segments = raw.split('/');
  if (segments.length > MAX_FOLDER_DEPTH) {
    throw new FileHttpError(400, `Folder depth is limited to ${MAX_FOLDER_DEPTH} levels`);
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.length > MAX_SEGMENT_LENGTH ||
      segment === '.' ||
      segment === '..' ||
      !SEGMENT_PATTERN.test(segment) ||
      segment.endsWith('.')
    ) {
      throw new FileHttpError(400, 'Invalid folder name');
    }
  }
  return segments;
}

/** Turns a channel name into a safe single folder segment. */
function channelFolderName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SEGMENT_LENGTH);
  return cleaned || DEFAULT_FOLDER;
}

/** Validates the display name of the uploaded file (kept verbatim in the DB). */
function cleanOriginalName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name) throw new FileHttpError(400, 'A file name is required');
  return name.slice(0, MAX_NAME_LENGTH);
}

/** Builds the on-disk file name: only a sanitized basename, never a path. */
export function sanitizeDiskName(original: string): string {
  const base = original.split(/[\\/]/).pop() ?? '';
  let safe = base.replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^[.\s]+/, '');
  if (safe.length > MAX_DISK_NAME_LENGTH) {
    const dot = safe.lastIndexOf('.');
    const ext = dot > 0 && safe.length - dot <= 12 ? safe.slice(dot) : '';
    safe = safe.slice(0, MAX_DISK_NAME_LENGTH - ext.length) + ext;
  }
  return safe || 'archivo';
}

/**
 * True when `target` is `root` or lies under it. Uses the platform separator, so it also works
 * with Windows paths (`C:\\data\\files\\x`); `separator` only exists so tests can check that.
 */
export function isInside(root: string, target: string, separator: string = sep): boolean {
  return target === root || target.startsWith(root.endsWith(separator) ? root : root + separator);
}

/**
 * Creates the folder one level at a time, refusing symlinks, so nothing is ever created
 * outside the files root. Returns the real path of the final directory.
 */
export function ensureFolder(root: string, segments: string[]): string {
  let current = root;
  for (const segment of segments) {
    const next = join(current, segment);
    let st = lstatSync(next, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(next);
      st = lstatSync(next);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new FileHttpError(400, 'Invalid folder');
    current = next;
  }
  const real = realpathSync(current);
  if (!isInside(root, real)) throw new FileHttpError(400, 'Invalid folder');
  return real;
}

function asciiFallback(name: string): string {
  return name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%;]/g, '_');
}

function contentDisposition(name: string): string {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback(name)}"; filename*=UTF-8''${encoded}`;
}

/** Lists existing sub-folders (relative, "/"-separated), without following symlinks. */
function listFolders(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > MAX_FOLDER_DEPTH || found.length >= MAX_LISTED_FOLDERS) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      if (found.length >= MAX_LISTED_FOLDERS) return;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      found.push(rel);
      walk(join(dir, entry.name), rel, depth + 1);
    }
  };
  walk(root, '', 1);
  return found.sort((a, b) => a.localeCompare(b));
}

/** Authenticated generic file upload (streamed) and download (always as attachment). */
export function registerFileRoutes(app: FastifyInstance, db: DB, config: AppConfig, space = new UploadSpace(db, config)): void {
  const auth = requireAuth(db, config);
  const filesRoot = resolveFilesDir(config);
  mkdirSync(filesRoot, { recursive: true });
  // Uploads cut by a crash or a power cut leave `.part` files no request will finish: gone on start.
  const swept = sweepStaleParts(filesRoot, UPLOAD_IDLE_MS);
  if (swept > 0) app.log.warn(`deleted ${swept} unfinished upload(s) left in ${filesRoot}`);

  const insertFile = db.prepare(
    'INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const findFile = db.prepare(
    'SELECT id, original_name AS name, stored_path AS storedPath, folder, size, created_at AS createdAt, video_width AS videoWidth, video_height AS videoHeight FROM chat_files WHERE id = ?',
  );
  const saveVideoSize = db.prepare('UPDATE chat_files SET video_width = ?, video_height = ? WHERE id = ?');
  /** One ffprobe per file at a time, even with many clients asking for the same /meta. */
  const probing = new Map<string, Promise<VideoSize | null>>();

  /** Display size of a video, probed once and kept in the row (old uploads get it on first view). */
  const videoSize = async (row: FileRow): Promise<VideoSize | null> => {
    if (row.videoWidth != null && row.videoHeight != null) {
      return row.videoWidth > 0 && row.videoHeight > 0 ? { width: row.videoWidth, height: row.videoHeight } : null;
    }
    let pending = probing.get(row.id);
    if (!pending) {
      pending = (async () => {
        let size: VideoSize | null = null;
        try {
          const root = realRoot();
          const real = realpathSync(resolve(root, row.storedPath));
          if (isInside(root, real)) size = await probeVideoSize(config.ffprobePath, real);
        } catch {
          size = null;
        }
        saveVideoSize.run(size?.width ?? 0, size?.height ?? 0, row.id);
        return size;
      })().finally(() => probing.delete(row.id));
      probing.set(row.id, pending);
    }
    return pending;
  };
  const findChannel = db.prepare("SELECT name FROM channels WHERE id = ? AND type = 'text'");

  /** Real path of the files root, resolved on demand (the directory may be remounted). */
  const realRoot = () => realpathSync(filesRoot);

  /** Where a new upload goes (folder from `folder`, else the channel's, else «general») and its names on disk. */
  const planUpload = (query: UploadQuery): UploadTarget => {
    const originalName = cleanOriginalName(query.name ?? '');
    let folderSegments: string[];
    if (query.folder !== undefined && query.folder !== '') {
      folderSegments = parseFolder(query.folder);
    } else {
      const channelId = Number(query.channelId);
      const channel = Number.isInteger(channelId) ? (findChannel.get(channelId) as { name: string } | undefined) : undefined;
      folderSegments = [channel ? channelFolderName(channel.name) : DEFAULT_FOLDER];
    }
    const root = realRoot();
    const id = randomUUID();
    return {
      id,
      root,
      originalName,
      folder: folderSegments.join('/'),
      folderSegments,
      diskName: `${id}-${sanitizeDiskName(originalName)}`,
      partPath: join(stagingDir(root), `${id}.part`),
    };
  };

  /**
   * Creates the destination folder (only now: an abandoned upload leaves no folders behind), moves the complete
   * `.part` into it and records it; returns the body of the 201 answer.
   */
  const finishUpload = (target: UploadTarget, size: number, mimeType: string, userId: number): StoredUpload => {
    const finalPath = join(ensureFolder(target.root, target.folderSegments), target.diskName);
    renameSync(target.partPath, finalPath);
    insertFile.run(
      target.id,
      target.originalName,
      relative(target.root, finalPath),
      target.folder,
      size,
      mimeType.slice(0, 200) || 'application/octet-stream',
      userId,
      Date.now(),
    );
    return { id: target.id, url: `/api/files/${target.id}`, name: target.originalName, size, folder: target.folder };
  };

  const uploadQuerySchema = {
    type: 'object',
    properties: {
      name: { type: 'string', maxLength: 1024 },
      folder: { type: 'string', maxLength: 512 },
      channelId: { type: 'string', maxLength: 12 },
    },
  } as const;

  app.register(async (scope) => {
    // Hand the raw request stream to the route: the body is never buffered in memory.
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));

    // Whole file in one request (up to MAX_FILE_BYTES). Behind a CDN with a per-request limit (Cloudflare: 100 MB)
    // the web app sends big files in parts instead (fileUploads.ts).
    scope.post<{ Querystring: UploadQuery }>(
      '/api/files',
      { onRequest: auth, schema: { querystring: uploadQuerySchema } },
      async (request, reply) => {
        let partPath: string | null = null;
        let reserved: string | null = null;
        try {
          const declared = Number(request.headers['content-length']);
          if (Number.isFinite(declared) && declared > config.maxFileBytes) {
            reply.header('connection', 'close');
            throw new FileHttpError(413, `File exceeds the ${config.maxFileBytes} byte limit`);
          }
          const body = request.body as NodeJS.ReadableStream | undefined;
          if (!body || typeof (body as { pipe?: unknown }).pipe !== 'function') {
            throw new FileHttpError(415, 'Send the file as a raw request body');
          }
          const userId = request.user!.id;
          const target = planUpload(request.query);
          // Quota and free space: the declared size must fit, and the body is cut where the room ends.
          const room = space.room(userId, target.root, Number.isFinite(declared) && declared > 0 ? declared : 1);
          space.reserve(target.id, userId, Number.isFinite(declared) && declared > 0 ? declared : 0);
          reserved = target.id;
          partPath = target.partPath;
          const size = await writeLimited(body, target.partPath, 'wx', Math.min(config.maxFileBytes, room));
          if (size === 0) throw new FileHttpError(400, 'Empty files are not allowed');
          const stored = finishUpload(target, size, String(request.headers['content-type'] ?? ''), userId);
          partPath = null;
          return reply.code(201).send(stored);
        } catch (err) {
          if (partPath) rmSync(partPath, { force: true });
          return sendUploadError(request, reply, err);
        } finally {
          if (reserved) space.release(reserved);
        }
      },
    );

    registerChunkedUploadRoutes(scope, config, auth, { planUpload, finishUpload, querySchema: uploadQuerySchema,
      space,
      sweepOrphans: () => void sweepStaleParts(join(realRoot(), STAGING_DIR), UPLOAD_IDLE_MS, Date.now(), 0),
    });
  });

  app.get('/api/files/folders', { onRequest: auth }, async () => {
    return { folders: listFolders(realRoot()) };
  });

  app.get<{ Params: { id: string } }>('/api/files/:id/meta', { onRequest: auth }, async (request, reply) => {
    const row = FILE_ID_PATTERN.test(request.params.id)
      ? (findFile.get(request.params.id) as FileRow | undefined)
      : undefined;
    if (!row) return reply.code(404).send({ error: 'File not found' });
    const videoType = VIDEO_MIME_BY_EXT[extname(row.name).toLowerCase()];
    const dims = videoType ? await videoSize(row) : null;
    return {
      id: row.id,
      name: row.name,
      size: row.size,
      folder: row.folder,
      createdAt: row.createdAt,
      ...(videoType ? { kind: 'video', mimeType: videoType } : {}),
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  });

  // Inline playback of videos with HTTP Range support (seeking). Only known video
  // extensions are served this way; everything else stays download-only.
  app.get<{ Params: { id: string } }>('/api/files/:id/stream', { onRequest: auth }, async (request, reply) => {
    const row = FILE_ID_PATTERN.test(request.params.id)
      ? (findFile.get(request.params.id) as FileRow | undefined)
      : undefined;
    const videoType = row ? VIDEO_MIME_BY_EXT[extname(row.name).toLowerCase()] : undefined;
    if (!row || !videoType) return reply.code(404).send({ error: 'File not found' });

    let real: string;
    let total: number;
    try {
      const root = realRoot();
      real = realpathSync(resolve(root, row.storedPath));
      if (!isInside(root, real)) return reply.code(404).send({ error: 'File not found' });
      const st = statSync(real);
      if (!st.isFile()) return reply.code(404).send({ error: 'File not found' });
      total = st.size;
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }

    reply
      .header('content-type', videoType)
      .header('accept-ranges', 'bytes')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, max-age=3600');

    const rangeHeader = request.headers.range;
    if (!rangeHeader) {
      return reply.header('content-length', total).send(createReadStream(real));
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    let start = 0;
    let end = total - 1;
    if (match && (match[1] || match[2])) {
      if (match[1] === '') {
        // Suffix range: the last N bytes.
        start = Math.max(0, total - Number(match[2]));
      } else {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      }
    } else {
      return reply.code(416).header('content-range', `bytes */${total}`).send();
    }
    if (!Number.isFinite(start) || start >= total || start > end) {
      return reply.code(416).header('content-range', `bytes */${total}`).send();
    }
    return reply
      .code(206)
      .header('content-range', `bytes ${start}-${end}/${total}`)
      .header('content-length', end - start + 1)
      .send(createReadStream(real, { start, end }));
  });

  app.get<{ Params: { id: string } }>('/api/files/:id', { onRequest: auth }, async (request, reply) => {
    const row = FILE_ID_PATTERN.test(request.params.id)
      ? (findFile.get(request.params.id) as FileRow | undefined)
      : undefined;
    if (!row) return reply.code(404).send({ error: 'File not found' });

    let real: string;
    try {
      const root = realRoot();
      real = realpathSync(resolve(root, row.storedPath));
      if (!isInside(root, real)) return reply.code(404).send({ error: 'File not found' });
      if (!statSync(real).isFile()) return reply.code(404).send({ error: 'File not found' });
    } catch {
      return reply.code(404).send({ error: 'File not found' });
    }

    // Never rendered or executed by the browser, whatever the type (exe, html, svg…).
    return reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', contentDisposition(row.name))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .header('content-length', row.size)
      .send(createReadStream(real));
  });
}

export interface VideoSize {
  width: number;
  height: number;
}

/** Reads the first video stream's display size with ffprobe (rotation and pixel aspect applied). */
export async function probeVideoSize(ffprobePath: string, file: string): Promise<VideoSize | null> {
  const res = await runProcess(
    ffprobePath,
    [
      '-v', 'error', ...SAFE_INPUT_ARGS, '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation',
      '-of', 'json', file,
    ],
    { timeoutMs: 10_000, nice: 0 },
  );
  if (!res.ok) return null;
  try {
    const data = JSON.parse(res.stdout) as {
      streams?: Array<{
        width?: number;
        height?: number;
        sample_aspect_ratio?: string;
        tags?: { rotate?: string };
        side_data_list?: Array<{ rotation?: number }>;
      }>;
    };
    return videoSizeFromProbe(data.streams?.[0]);
  } catch {
    return null;
  }
}

export function videoSizeFromProbe(
  stream:
    | { width?: number; height?: number; sample_aspect_ratio?: string; tags?: { rotate?: string }; side_data_list?: Array<{ rotation?: number }> }
    | undefined,
): VideoSize | null {
  let width = Number(stream?.width);
  let height = Number(stream?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const [num = 0, den = 0] = (stream?.sample_aspect_ratio ?? '').split(':').map(Number);
  if (num > 0 && den > 0 && num !== den) width = Math.round((width * num) / den);
  const rotation = Number(stream?.side_data_list?.find((d) => d.rotation != null)?.rotation ?? stream?.tags?.rotate ?? 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  return { width: Math.min(width, 16384), height: Math.min(height, 16384) };
}

interface FileRow {
  id: string;
  name: string;
  storedPath: string;
  folder: string;
  size: number;
  createdAt: number;
  videoWidth: number | null;
  videoHeight: number | null;
}

/**
 * Stores an in-memory buffer (used for chat images) under the files root, in the channel's
 * folder, with the same validation/naming as streamed uploads. Returns the new file id.
 */
export function saveBufferToFiles(
  db: DB,
  config: AppConfig,
  input: { buffer: Buffer; name: string; mimeType: string; channelId?: number; userId: number },
): { id: string; folder: string } {
  mkdirSync(resolveFilesDir(config), { recursive: true });
  const root = realpathSync(resolveFilesDir(config));
  const channel =
    input.channelId !== undefined && Number.isInteger(input.channelId)
      ? (db.prepare("SELECT name FROM channels WHERE id = ? AND type = 'text'").get(input.channelId) as
          | { name: string }
          | undefined)
      : undefined;
  const folder = channel ? channelFolderName(channel.name) : DEFAULT_FOLDER;
  const dir = ensureFolder(root, [folder]);
  const id = randomUUID();
  const finalPath = join(dir, `${id}-${sanitizeDiskName(input.name)}`);
  writeFileSync(finalPath, input.buffer, { flag: 'wx', mode: 0o640 });
  db.prepare(
    'INSERT INTO chat_files (id, original_name, stored_path, folder, size, mime_type, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.name, relative(root, finalPath), folder, input.buffer.length, input.mimeType, input.userId, Date.now());
  return { id, folder };
}

const ATTACHMENT_URL_PATTERN = /^\/api\/(?:uploads|files)\/([a-f0-9-]{8,64})$/i;

/**
 * Removes the stored file behind a message attachment URL, unless another message still
 * references it. The path is re-validated to live inside the files root (no traversal,
 * no symlink escape); a row pointing outside is dropped but the target is never touched.
 * Returns true when the registry row was removed.
 */
export function deleteAttachmentFile(db: DB, config: AppConfig, attachmentUrl: string | null | undefined): boolean {
  const match = attachmentUrl ? ATTACHMENT_URL_PATTERN.exec(attachmentUrl) : null;
  if (!match) return false;
  const id = match[1]!;

  const stillUsed = db
    .prepare('SELECT 1 FROM messages WHERE attachment_url IN (?, ?) LIMIT 1')
    .get(`/api/files/${id}`, `/api/uploads/${id}`);
  if (stillUsed) return false;

  const row = db.prepare('SELECT stored_path AS storedPath FROM chat_files WHERE id = ?').get(id) as
    | { storedPath: string }
    | undefined;
  if (!row) return false;

  try {
    const root = realpathSync(resolveFilesDir(config));
    const target = resolve(root, row.storedPath);
    // Check the literal path first (so ".." never reaches the disk), then the symlink-free one.
    if (isInside(root, target) && target !== root) {
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile() && isInside(root, realpathSync(target))) {
        unlinkSync(target);
      }
    }
  } catch {
    // Missing or unreadable file: nothing to remove on disk.
  }
  db.prepare('DELETE FROM chat_files WHERE id = ?').run(id);
  return true;
}
