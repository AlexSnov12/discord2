import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { AccessToken } from 'livekit-server-sdk';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { avatarCache } from '../avatar.js';
import { requireAuth, visibleName } from '../auth.js';
import { absoluteAvatarUrl, NekoLogins } from '../neko.js';
import { isPublicFetchUrl, isSafeServerFetchUrl, isTikTokUrl, validateMediaUrl } from '../urls.js';
import { cookieArgs, NO_GENERIC_EXTRACTOR, runYtDlp } from '../ytdlp.js';
import { killGroup, spawnGroup } from '../processGroup.js';
import { FALLBACK_RING_URL, RING_ROUTE, RingTone } from '../ringTone.js';

const FIRST_BYTE_TIMEOUT_MS = 30_000;
const VIDEO_DOWNLOAD_TIMEOUT_MS = 120_000;
const VIDEO_CACHE_TTL_MS = 60 * 60 * 1000;
const VIDEO_MAX_FILESIZE = '150M';
const VIDEO_MIME: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska' };

/** Parses a single-range `Range: bytes=a-b` header; null = not satisfiable / malformed. */
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!(start <= end) || start >= size) return null;
  return { start, end };
}

export function livekitRoomName(channelId: number): string {
  return `voice-${channelId}`;
}

function sniffAudioType(chunk: Buffer): string {
  if (chunk.length >= 4 && chunk.readUInt32BE(0) === 0x1a45dfa3) return 'audio/webm';
  if (chunk.length >= 8 && chunk.toString('latin1', 4, 8) === 'ftyp') return 'audio/mp4';
  if (chunk.length >= 4 && chunk.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg';
  if (chunk.length >= 3 && (chunk.toString('latin1', 0, 3) === 'ID3' || (chunk[0] === 0xff && (chunk[1]! & 0xe0) === 0xe0))) {
    return 'audio/mpeg';
  }
  return 'application/octet-stream';
}

export function registerMediaRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
  ring: RingTone = new RingTone(config, app.log),
): void {
  const auth = requireAuth(db, config);
  const getChannel = db.prepare('SELECT id, type FROM channels WHERE id = ?');
  let activeAudioStreams = 0;

  app.post<{ Body: { channelId: number; includeViewer?: boolean } }>(
    '/api/media/livekit-token',
    {
      onRequest: auth,
      schema: {
        body: {
          type: 'object',
          required: ['channelId'],
          properties: {
            channelId: { type: 'integer', minimum: 1 },
            includeViewer: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      const channel = getChannel.get(request.body.channelId) as { id: number; type: string } | undefined;
      if (!channel) return reply.code(404).send({ error: 'Channel not found' });
      if (channel.type !== 'voice') return reply.code(400).send({ error: 'Not a voice channel' });

      const room = livekitRoomName(channel.id);
      const identity = `user-${user.id}`;
      const at = new AccessToken(config.livekitApiKey, config.livekitApiSecret, {
        identity,
        name: visibleName(user),
        ttl: config.livekitTokenTtlSec,
        metadata: JSON.stringify({ userId: user.id, role: user.role }),
      });
      // No data channels: chat, playlist, whiteboard and stickers go through the WebSocket (least privilege).
      at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false });

      let viewerToken: string | undefined;
      if (request.body.includeViewer) {
        const viewerAt = new AccessToken(config.livekitApiKey, config.livekitApiSecret, {
          identity: `${identity}-viewer`,
          name: visibleName(user),
          ttl: config.livekitTokenTtlSec,
          metadata: JSON.stringify({ userId: user.id, role: user.role, isViewer: true }),
        });
        viewerAt.addGrant({
          roomJoin: true,
          room,
          canPublish: false,
          canSubscribe: true,
          canPublishData: false,
        });
        viewerToken = await viewerAt.toJwt();
      }

      return {
        token: await at.toJwt(),
        ...(viewerToken ? { viewerToken } : {}),
        url: config.livekitPublicUrl,
        room,
        identity,
      };
    },
  );

  const nekoLogins = new NekoLogins(config);
  app.addHook('onClose', async () => nekoLogins.close());

  app.get('/api/media/neko-config', { onRequest: auth }, async (request, reply) => {
    const user = request.user!;
    const isAdmin = user.role === 'admin';
    const avatarUrl = avatarCache(db).ref(user.id);
    // The answer may carry a one-time password: never cache it.
    reply.header('cache-control', 'no-store');
    if (!config.nekoEnabled) {
      return {
        enabled: false,
        path: config.nekoPath,
        displayName: user.displayName || user.username,
        avatarUrl,
        isAdmin,
      };
    }
    const absolute = absoluteAvatarUrl(config, avatarUrl, request.headers, request.protocol);
    const login = await nekoLogins.issue(
      { id: user.id, username: user.username, displayName: user.displayName, isAdmin, avatarUrl: absolute },
      absolute,
    );
    return {
      enabled: true,
      path: config.nekoPath,
      displayName: user.displayName || user.username,
      avatarUrl,
      isAdmin,
      // Auto-login so Neko shows the Discord 2 name and avatar; absent if Neko was unreachable.
      // Valid for `expiresInSec` only: the client asks again for every new tab or reload.
      ...(login ? { login } : {}),
    };
  });

  /**
   * Optional low-bandwidth audio-only relay via yt-dlp (~128–192 kbps).
   * Disabled unless AUDIO_PROXY_ENABLED=true; concurrency is capped to
   * protect the ~10 Mbps upload.
   */
  app.get<{ Querystring: { url: string } }>(
    '/api/media/audio-proxy',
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
      if (!config.audioProxyEnabled) {
        return reply.code(503).send({ error: 'Audio relay is disabled' });
      }
      const url = validateMediaUrl(request.query.url);
      if (activeAudioStreams >= config.audioProxyMaxConcurrent) {
        return reply.code(429).send({ error: 'Too many active audio streams' });
      }
      if (!url || !(await isSafeServerFetchUrl(url))) {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      if (activeAudioStreams >= config.audioProxyMaxConcurrent) {
        return reply.code(429).send({ error: 'Too many active audio streams' });
      }

      activeAudioStreams++;
      const child = spawnGroup(
        config.ytDlpPath,
        [
          ...cookieArgs(config),
          '--js-runtimes',
          'node',
          '--no-playlist',
          '--quiet',
          '--no-warnings',
          ...NO_GENERIC_EXTRACTOR,
          '-f',
          'bestaudio[abr<=192][ext=webm]/bestaudio[abr<=192]/bestaudio',
          '-o',
          '-',
          '--',
          url.href,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeAudioStreams--;
        killGroup(child);
      };
      child.once('close', release);
      request.raw.once('close', release);

      const first = await new Promise<Buffer | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), FIRST_BYTE_TIMEOUT_MS);
        const done = (value: Buffer | null) => {
          clearTimeout(timer);
          resolve(value);
        };
        child.stdout!.once('data', (chunk: Buffer) => {
          child.stdout!.pause();
          done(chunk);
        });
        child.once('error', () => done(null));
        child.once('close', () => done(null));
      });

      if (!first) {
        release();
        request.log.warn({ url: url.href }, 'audio relay failed to start');
        return reply.code(502).send({ error: 'Could not fetch audio' });
      }

      const out = new PassThrough();
      out.write(first);
      child.stdout!.pipe(out);
      return reply
        .header('content-type', sniffAudioType(first))
        .header('cache-control', 'no-store')
        .send(out);
    },
  );

  /**
   * Video relay for sources with no embeddable player (TikTok). yt-dlp
   * downloads the short clip once into a cache directory and the file is
   * served with Range support, so every client can seek/sync like a plain
   * <video src>. Restricted to TikTok hosts: it is not an open proxy.
   */
  const videoJobs = new Map<string, Promise<string | null>>();
  const pruneVideoCache = async () => {
    try {
      const now = Date.now();
      for (const name of await readdir(config.videoCacheDir)) {
        const full = join(config.videoCacheDir, name);
        const st = await stat(full).catch(() => null);
        if (st && now - st.mtimeMs > VIDEO_CACHE_TTL_MS) await unlink(full).catch(() => undefined);
      }
    } catch {
      // cache dir may not exist yet
    }
  };
  const findCached = async (key: string): Promise<string | null> => {
    try {
      const name = (await readdir(config.videoCacheDir)).find((f) => f.startsWith(`${key}.`) && !f.endsWith('.part'));
      return name ? join(config.videoCacheDir, name) : null;
    } catch {
      return null;
    }
  };
  const fetchVideo = async (href: string, key: string): Promise<string | null> => {
    const cached = await findCached(key);
    if (cached) return cached;
    const existing = videoJobs.get(key);
    if (existing) return existing;
    const job = (async () => {
      await mkdir(config.videoCacheDir, { recursive: true });
      void pruneVideoCache();
      await runYtDlp(
        config,
        [
          ...cookieArgs(config),
          '--no-playlist',
          '--quiet',
          '--no-warnings',
          ...NO_GENERIC_EXTRACTOR,
          '--max-filesize',
          VIDEO_MAX_FILESIZE,
          '-f',
          'best[ext=mp4][height<=720]/best[ext=mp4]/best',
          '-o',
          join(config.videoCacheDir, `${key}.%(ext)s`),
          '--',
          href,
        ],
        { timeoutMs: VIDEO_DOWNLOAD_TIMEOUT_MS, maxBytes: 64 * 1024 },
      );
      return findCached(key);
    })().finally(() => videoJobs.delete(key));
    videoJobs.set(key, job);
    return job;
  };

  app.get<{ Querystring: { url: string } }>(
    '/api/media/video-proxy',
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
      const url = validateMediaUrl(request.query.url);
      if (!url || !isPublicFetchUrl(url) || !isTikTokUrl(url)) {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      const key = createHash('sha256').update(url.href).digest('hex').slice(0, 32);
      if (!(await findCached(key)) && videoJobs.size >= config.audioProxyMaxConcurrent && !videoJobs.has(key)) {
        return reply.code(429).send({ error: 'Too many active video downloads' });
      }
      const file = await fetchVideo(url.href, key);
      if (!file) {
        request.log.warn({ url: url.href }, 'video relay failed');
        return reply.code(502).send({ error: 'Could not fetch video' });
      }
      const { size } = await stat(file);
      const ext = file.split('.').pop() ?? 'mp4';
      reply.header('content-type', VIDEO_MIME[ext] ?? 'video/mp4').header('accept-ranges', 'bytes').header('cache-control', 'private, max-age=300');
      const rangeHeader = request.headers.range;
      if (rangeHeader) {
        const range = parseRange(rangeHeader, size);
        if (!range) return reply.code(416).header('content-range', `bytes */${size}`).send();
        return reply
          .code(206)
          .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
          .header('content-length', range.end - range.start + 1)
          .send(createReadStream(file, { start: range.start, end: range.end }));
      }
      return reply.header('content-length', size).send(createReadStream(file));
    },
  );

  /**
   * The «Llamar a todos» ring song, cached once on the server (see ringTone.ts). While it is not
   * there, this redirects to the built-in ring tone. `?v=` follows CALL_RING_URL, so it can be cached.
   */
  app.get(RING_ROUTE, { onRequest: auth }, async (request, reply) => {
    const file = ring.file();
    if (!file) {
      void ring.ensure();
      return reply.code(302).header('cache-control', 'no-store').header('location', FALLBACK_RING_URL).send();
    }
    const { size } = await stat(file.path);
    reply
      .header('content-type', file.mime)
      .header('accept-ranges', 'bytes')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=86400');
    const rangeHeader = request.headers.range;
    if (rangeHeader) {
      const range = parseRange(rangeHeader, size);
      if (!range) return reply.code(416).header('content-range', `bytes */${size}`).send();
      return reply
        .code(206)
        .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
        .header('content-length', range.end - range.start + 1)
        .send(createReadStream(file.path, { start: range.start, end: range.end }));
    }
    return reply.header('content-length', size).send(createReadStream(file.path));
  });

  app.get<{ Querystring: { q?: string } }>(
    '/api/media/search',
    { onRequest: auth },
    async (request, reply) => {
      const q = (request.query.q ?? '').trim();
      if (!q || q.length > 120) {
        return reply.code(400).send({ error: 'Search query must be 1 to 120 characters' });
      }

      const rawJson = await runYtDlp(
        config,
        ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch8:${q}`],
        { timeoutMs: 12_000, maxBytes: 1024 * 1024 },
      );

      if (!rawJson) {
        return reply.code(502).send({ error: 'Media search unavailable' });
      }

      try {
        const parsed = JSON.parse(rawJson) as {
          entries?: Array<{
            id?: string;
            title?: string;
            url?: string;
            webpage_url?: string;
            channel?: string;
            uploader?: string;
            duration?: number;
            thumbnails?: Array<{ url?: string }>;
          }>;
        };
        const results = (parsed.entries ?? [])
          .filter((e) => e.id && e.title)
          .map((e) => ({
            id: String(e.id),
            title: String(e.title),
            url: e.webpage_url || e.url || `https://www.youtube.com/watch?v=${e.id}`,
            channel: String(e.channel ?? e.uploader ?? 'YouTube'),
            durationSec: typeof e.duration === 'number' ? Math.round(e.duration) : null,
            thumbnail: e.thumbnails?.[0]?.url ?? null,
          }));
        return { results };
      } catch {
        return reply.code(502).send({ error: 'Invalid search response' });
      }
    },
  );
}
