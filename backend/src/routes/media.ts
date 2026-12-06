import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { AccessToken } from 'livekit-server-sdk';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { avatarRef } from '../avatar.js';
import { requireAuth } from '../auth.js';
import { absoluteAvatarUrl, nekoCredentials, provisionNekoMember } from '../neko.js';
import { isPublicFetchUrl, validateMediaUrl } from '../urls.js';

const FIRST_BYTE_TIMEOUT_MS = 30_000;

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

export function registerMediaRoutes(app: FastifyInstance, db: DB, config: AppConfig): void {
  const auth = requireAuth(db, config);
  const getChannel = db.prepare('SELECT id, type FROM channels WHERE id = ?');
  let activeAudioStreams = 0;

  app.post<{ Body: { channelId: number; includeViewer?: boolean } }>(
    '/api/media/livekit-token',
    {
      preHandler: auth,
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
        name: user.username,
        ttl: '6h',
        metadata: JSON.stringify({ userId: user.id, role: user.role }),
      });
      at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true });

      let viewerToken: string | undefined;
      if (request.body.includeViewer) {
        const viewerAt = new AccessToken(config.livekitApiKey, config.livekitApiSecret, {
          identity: `${identity}-viewer`,
          name: user.username,
          ttl: '6h',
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

  app.get('/api/media/neko-config', { preHandler: auth }, async (request) => {
    const user = request.user!;
    const isAdmin = user.role === 'admin';
    const avatarUrl = avatarRef(user.id, user.avatarUrl);
    const absolute = absoluteAvatarUrl(config, avatarUrl, request.headers, request.protocol);
    const provisioned = await provisionNekoMember(
      config,
      { id: user.id, username: user.username, displayName: user.displayName, isAdmin, avatarUrl: absolute },
      absolute,
    );
    const { usr, pwd } = nekoCredentials(config, user.id);
    return {
      path: config.nekoPath,
      displayName: user.displayName || user.username,
      avatarUrl,
      isAdmin,
      // Auto-login so Neko shows the Discord 2 name and avatar; null if Neko was unreachable.
      ...(provisioned ? { login: { usr, pwd } } : {}),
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
      if (!config.audioProxyEnabled) {
        return reply.code(503).send({ error: 'Audio relay is disabled' });
      }
      const url = validateMediaUrl(request.query.url);
      if (!url || !isPublicFetchUrl(url)) {
        return reply.code(400).send({ error: 'Invalid URL' });
      }
      if (activeAudioStreams >= config.audioProxyMaxConcurrent) {
        return reply.code(429).send({ error: 'Too many active audio streams' });
      }

      activeAudioStreams++;
      const cookieArgs =
        config.ytdlpCookiesPath && existsSync(config.ytdlpCookiesPath)
          ? ['--cookies', config.ytdlpCookiesPath]
          : [];
      const child = spawn(
        config.ytDlpPath,
        [
          ...cookieArgs,
          '--js-runtimes',
          'node',
          '--no-playlist',
          '--quiet',
          '--no-warnings',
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
        if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
      };
      child.once('close', release);
      request.raw.once('close', release);

      const first = await new Promise<Buffer | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), FIRST_BYTE_TIMEOUT_MS);
        const done = (value: Buffer | null) => {
          clearTimeout(timer);
          resolve(value);
        };
        child.stdout.once('data', (chunk: Buffer) => {
          child.stdout.pause();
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
      child.stdout.pipe(out);
      return reply
        .header('content-type', sniffAudioType(first))
        .header('cache-control', 'no-store')
        .send(out);
    },
  );

  app.get<{ Querystring: { q?: string } }>(
    '/api/media/search',
    { preHandler: auth },
    async (request, reply) => {
      const q = (request.query.q ?? '').trim();
      if (!q || q.length > 120) {
        return reply.code(400).send({ error: 'Search query must be 1 to 120 characters' });
      }

      const rawJson = await new Promise<string | null>((resolve) => {
        const child = spawn(
          'yt-dlp',
          ['--flat-playlist', '--dump-single-json', '--no-warnings', `ytsearch8:${q}`],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const maxBytes = 1024 * 1024;
        const timer = setTimeout(() => {
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
          resolve(null);
        }, 12_000);

        child.stdout.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= maxBytes) chunks.push(chunk);
        });
        child.once('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          if (code !== 0) {
            resolve(null);
            return;
          }
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      });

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
