import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { JellyfinRoomError, MAX_JELLYFIN_QUEUE, type JellyfinActor } from '../jellyfinRoom.js';
import { requireAuth } from '../auth.js';
import {
  JELLYFIN_ID_RE,
  JellyfinClient,
  JellyfinError,
  ViewerBudget,
  capHlsQuery,
  deviceIdFor,
  rewriteM3u8,
  safeHlsPath,
  stripKeyParams,
  type JellyfinItem,
} from '../jellyfin.js';

export interface JellyfinRouteHooks {
  /** The group picked something to watch: the hub stores it and broadcasts `jellyfin:state`. */
  onSelect?: (item: JellyfinItem, username: string) => void;
  /** Titles appended to the shared queue; returns how many fit. */
  onEnqueue?: (items: JellyfinItem[], actor: JellyfinActor) => number;
}

const ERROR_STATUS: Record<JellyfinError['code'], number> = {
  JELLYFIN_DISABLED: 503,
  JELLYFIN_UNREACHABLE: 502,
  JELLYFIN_AUTH: 502,
  JELLYFIN_NOT_FOUND: 404,
  JELLYFIN_ERROR: 502,
};

/** Headers copied from Jellyfin's media responses to the browser. */
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
const MEDIA_TIMEOUT_MS = 30_000;
/** How long a cap or a direct-play grant handed out by /playback stays valid. */
const GRANT_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_GRANTS = 2000;

/** Small TTL map (play sessions and direct-play grants), bounded in size. */
class Grants<V> {
  private readonly map = new Map<string, { value: V; expires: number }>();
  set(key: string, value: V): void {
    const now = Date.now();
    this.map.delete(key);
    this.map.set(key, { value, expires: now + GRANT_TTL_MS });
    for (const [k, v] of this.map) {
      if (this.map.size <= MAX_GRANTS && v.expires > now) break;
      this.map.delete(k);
    }
  }
  get(key: string): V | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }
}

/** PlaySessionId of an HLS query, matched case-insensitively. */
function playSessionOf(query: string): string | null {
  for (const [k, v] of new URLSearchParams(query)) if (k.toLowerCase() === 'playsessionid') return v;
  return null;
}

function sendJellyfinError(reply: FastifyReply, err: unknown, request: FastifyRequest) {
  if (err instanceof JellyfinError) {
    return reply.code(ERROR_STATUS[err.code]).send({ error: err.code, message: err.message });
  }
  request.log.error({ err }, 'jellyfin route failed');
  return reply.code(500).send({ error: 'INTERNAL', message: 'Error interno' });
}

/**
 * Streams a Jellyfin media response to the browser (Range passthrough). The upstream request is
 * aborted as soon as the browser goes away, so a closed tab never keeps a transcode alive.
 */
async function pipeMedia(
  client: JellyfinClient,
  request: FastifyRequest,
  reply: FastifyReply,
  path: string,
  deviceId: string,
): Promise<FastifyReply> {
  const controller = new AbortController();
  const firstByte = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
  request.raw.once('close', () => controller.abort());
  const headers: Record<string, string> = {};
  if (typeof request.headers.range === 'string') headers.range = request.headers.range;
  let res: Response;
  try {
    res = await client.request(path, { deviceId, headers, signal: controller.signal });
  } catch (err) {
    clearTimeout(firstByte);
    return sendJellyfinError(reply, err, request);
  }
  clearTimeout(firstByte);
  if (res.status === 401 || res.status === 403) {
    return sendJellyfinError(reply, new JellyfinError('JELLYFIN_AUTH', 'Jellyfin rechazó la clave API'), request);
  }
  if (!res.ok || !res.body) {
    return reply.code(res.status === 416 ? 416 : 502).send({ error: 'JELLYFIN_ERROR', message: `Jellyfin respondió ${res.status}` });
  }
  reply.code(res.status);
  for (const name of PASS_HEADERS) {
    const value = res.headers.get(name);
    if (value) reply.header(name, value);
  }
  reply.header('cache-control', 'private, no-store');
  const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
  body.on('error', () => controller.abort());
  return reply.send(body);
}

export function registerJellyfinRoutes(app: FastifyInstance, db: DB, config: AppConfig, hooks: JellyfinRouteHooks = {}): JellyfinClient {
  const auth = requireAuth(db, config);
  const client = new JellyfinClient(config);
  const budget = new ViewerBudget(config.jellyfinMaxBitrate, config.jellyfinTotalBitrate);
  /** Cap each HLS play session was started with (`<userId>:<playSessionId>`). */
  const sessionCaps = new Grants<number>();
  /** Titles this user was told to play directly (`<userId>:<itemId>`). */
  const directGrants = new Grants<true>();

  const ensureEnabled = (reply: FastifyReply): boolean => {
    if (client.enabled) return true;
    void reply.code(503).send({ error: 'JELLYFIN_DISABLED', message: 'Jellyfin no está configurado en este servidor' });
    return false;
  };

  /** Whether the activity is set up and Jellyfin answers (never reveals the URL or the key). */
  app.get('/api/jellyfin/status', { onRequest: auth }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!client.enabled) return { configured: false, reachable: false };
    try {
      const info = await client.status();
      return {
        configured: true,
        reachable: true,
        ...info,
        maxBitrate: config.jellyfinMaxBitrate,
        totalBitrate: config.jellyfinTotalBitrate,
        viewers: budget.activeViewers(),
      };
    } catch (err) {
      const code = err instanceof JellyfinError ? err.code : 'JELLYFIN_ERROR';
      const message = err instanceof JellyfinError ? err.message : 'Error al consultar Jellyfin';
      return { configured: true, reachable: false, error: code, message };
    }
  });

  app.get('/api/jellyfin/views', { onRequest: auth }, async (request, reply) => {
    if (!ensureEnabled(reply)) return reply;
    try {
      return { items: await client.views() };
    } catch (err) {
      return sendJellyfinError(reply, err, request);
    }
  });

  app.get<{ Querystring: { parentId?: string; search?: string; start?: string; limit?: string } }>(
    '/api/jellyfin/items',
    { onRequest: auth },
    async (request, reply) => {
      if (!ensureEnabled(reply)) return reply;
      const { parentId, search } = request.query;
      const term = typeof search === 'string' ? search.trim().slice(0, 100) : '';
      if (!term && (typeof parentId !== 'string' || !JELLYFIN_ID_RE.test(parentId))) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'parentId o search requerido' });
      }
      const start = Math.max(0, Math.min(100_000, Number.parseInt(request.query.start ?? '0', 10) || 0));
      const limit = Math.max(1, Math.min(200, Number.parseInt(request.query.limit ?? '100', 10) || 100));
      try {
        return await client.items(term ? { search: term, start, limit } : { parentId, start, limit });
      } catch (err) {
        return sendJellyfinError(reply, err, request);
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/jellyfin/items/:id', { onRequest: auth }, async (request, reply) => {
    if (!ensureEnabled(reply)) return reply;
    if (!JELLYFIN_ID_RE.test(request.params.id)) return reply.code(400).send({ error: 'BAD_REQUEST', message: 'id inválido' });
    try {
      return await client.item(request.params.id);
    } catch (err) {
      return sendJellyfinError(reply, err, request);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { w?: string } }>(
    '/api/jellyfin/image/:id',
    { onRequest: auth },
    async (request, reply) => {
      if (!ensureEnabled(reply)) return reply;
      if (!JELLYFIN_ID_RE.test(request.params.id)) return reply.code(400).send({ error: 'BAD_REQUEST', message: 'id inválido' });
      const width = Math.max(64, Math.min(1280, Number.parseInt(request.query.w ?? '320', 10) || 320));
      let res: Response;
      try {
        res = await client.request(`/Items/${request.params.id}/Images/Primary?maxWidth=${width}&quality=85`);
      } catch (err) {
        return sendJellyfinError(reply, err, request);
      }
      const type = res.headers.get('content-type') ?? '';
      if (!res.ok || !type.startsWith('image/')) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Sin imagen' });
      reply.header('content-type', type).header('cache-control', 'private, max-age=86400');
      return reply.send(Buffer.from(await res.arrayBuffer()));
    },
  );

  /** Picks what the group watches; everyone with the panel open follows it. */
  app.post<{ Body: { itemId?: unknown } }>('/api/jellyfin/watch', { onRequest: auth }, async (request, reply) => {
    if (!ensureEnabled(reply)) return reply;
    const itemId = request.body?.itemId;
    if (typeof itemId !== 'string' || !JELLYFIN_ID_RE.test(itemId)) {
      return reply.code(400).send({ error: 'BAD_REQUEST', message: 'itemId inválido' });
    }
    try {
      const item = await client.item(itemId);
      if (!item.playable) return reply.code(400).send({ error: 'NOT_PLAYABLE', message: 'Eso no se puede reproducir' });
      hooks.onSelect?.(item, request.user!.username);
      return { ok: true, item };
    } catch (err) {
      return sendJellyfinError(reply, err, request);
    }
  });

  /**
   * Appends to the shared queue: one title, or every episode/video under a series, season or
   * folder (in viewing order, up to the queue capacity).
   */
  app.post<{ Body: { itemId?: unknown } }>('/api/jellyfin/queue', { onRequest: auth }, async (request, reply) => {
    if (!ensureEnabled(reply)) return reply;
    const itemId = request.body?.itemId;
    if (typeof itemId !== 'string' || !JELLYFIN_ID_RE.test(itemId)) {
      return reply.code(400).send({ error: 'BAD_REQUEST', message: 'itemId inválido' });
    }
    try {
      const item = await client.item(itemId);
      const items = item.playable ? [item] : item.isFolder ? await client.playableChildren(itemId, MAX_JELLYFIN_QUEUE) : [];
      if (items.length === 0) return reply.code(400).send({ error: 'NOT_PLAYABLE', message: 'No hay nada que reproducir ahí' });
      const user = request.user!;
      const added = hooks.onEnqueue?.(items, { id: user.id, username: user.username, isAdmin: user.role === 'admin' }) ?? 0;
      return { ok: true, added, requested: items.length };
    } catch (err) {
      if (err instanceof JellyfinRoomError) return reply.code(409).send({ error: 'QUEUE_FULL', message: err.message });
      return sendJellyfinError(reply, err, request);
    }
  });

  /** This viewer's stream for the item (direct file or HLS transcode), plus its tracks. */
  app.post<{ Body: { itemId?: unknown; audioStreamIndex?: unknown } }>(
    '/api/jellyfin/playback',
    { onRequest: auth },
    async (request, reply) => {
      if (!ensureEnabled(reply)) return reply;
      const { itemId, audioStreamIndex } = request.body ?? {};
      if (typeof itemId !== 'string' || !JELLYFIN_ID_RE.test(itemId)) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'itemId inválido' });
      }
      if (audioStreamIndex !== undefined && (!Number.isInteger(audioStreamIndex) || (audioStreamIndex as number) < 0)) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'audioStreamIndex inválido' });
      }
      reply.header('cache-control', 'no-store');
      const userId = request.user!.id;
      const maxBitrate = budget.capFor(userId);
      try {
        const playback = await client.playback(itemId, userId, {
          maxBitrate,
          ...(audioStreamIndex !== undefined ? { audioStreamIndex: audioStreamIndex as number } : {}),
        });
        if (playback.kind === 'direct') directGrants.set(`${userId}:${itemId}`, true);
        else if (playback.playSessionId) sessionCaps.set(`${userId}:${playback.playSessionId}`, maxBitrate);
        return { ...playback, maxBitrate };
      } catch (err) {
        return sendJellyfinError(reply, err, request);
      }
    },
  );

  /** Ends this viewer's transcode (switching title, leaving the panel). Accepts sendBeacon bodies. */
  app.post<{ Body: { playSessionId?: unknown } | string }>('/api/jellyfin/playback/stop', { onRequest: auth }, async (request, reply) => {
    if (!client.enabled) return reply.code(204).send();
    let body = request.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body) as { playSessionId?: unknown };
      } catch {
        body = {};
      }
    }
    const id = (body as { playSessionId?: unknown } | undefined)?.playSessionId;
    if (typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)) await client.stopEncoding(request.user!.id, id);
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string }; Querystring: { mediaSourceId?: string; playSessionId?: string } }>(
    '/api/jellyfin/direct/:id',
    { onRequest: auth },
    async (request, reply) => {
      if (!ensureEnabled(reply)) return reply;
      const { id } = request.params;
      const { mediaSourceId, playSessionId } = request.query;
      if (!JELLYFIN_ID_RE.test(id) || (mediaSourceId !== undefined && !JELLYFIN_ID_RE.test(mediaSourceId))) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'id inválido' });
      }
      // Only what /playback offered as direct play: the original file is not capped.
      if (!directGrants.get(`${request.user!.id}:${id}`)) {
        return reply.code(403).send({ error: 'NOT_GRANTED', message: 'Pide antes la reproducción (/api/jellyfin/playback)' });
      }
      budget.touch(request.user!.id);
      const q = new URLSearchParams({ static: 'true', deviceId: deviceIdFor(request.user!.id) });
      if (mediaSourceId) q.set('mediaSourceId', mediaSourceId);
      if (typeof playSessionId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(playSessionId)) q.set('playSessionId', playSessionId);
      return pipeMedia(client, request, reply, `/Videos/${id}/stream?${q}`, deviceIdFor(request.user!.id));
    },
  );

  /**
   * HLS transcode proxy: mirrors Jellyfin's `/videos/<id>/…` tree so the relative URLs inside
   * the playlists keep working. Playlists are rewritten (no key), segments are streamed.
   */
  app.get<{ Params: { '*': string } }>('/api/jellyfin/hls/*', { onRequest: auth }, async (request, reply) => {
    if (!ensureEnabled(reply)) return reply;
    const path = safeHlsPath(request.params['*'] ?? '');
    if (!path) return reply.code(400).send({ error: 'BAD_REQUEST', message: 'Ruta HLS inválida' });
    const rawQuery = request.raw.url?.includes('?') ? request.raw.url.slice(request.raw.url.indexOf('?')) : '';
    const userId = request.user!.id;
    const keyless = stripKeyParams(`${path}${rawQuery}`);
    const query = keyless.includes('?') ? keyless.slice(keyless.indexOf('?') + 1) : '';
    // The cap the session started with (so a normal request is never altered), else this
    // viewer's current share. Either way the browser cannot ask for more.
    const session = playSessionOf(query);
    const cap = (session ? sessionCaps.get(`${userId}:${session}`) : undefined) ?? budget.capFor(userId);
    budget.touch(userId);
    const target = `${path}?${capHlsQuery(query, cap)}`;
    const deviceId = deviceIdFor(userId);
    if (!/\.m3u8$/i.test(path)) return pipeMedia(client, request, reply, target, deviceId);
    try {
      const res = await client.request(target, { deviceId, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
      if (res.status === 401 || res.status === 403) throw new JellyfinError('JELLYFIN_AUTH', 'Jellyfin rechazó la clave API');
      if (!res.ok) return reply.code(502).send({ error: 'JELLYFIN_ERROR', message: `Jellyfin respondió ${res.status}` });
      reply.header('content-type', 'application/vnd.apple.mpegurl').header('cache-control', 'private, no-store');
      return rewriteM3u8(await res.text());
    } catch (err) {
      return sendJellyfinError(reply, err, request);
    }
  });

  app.get<{ Params: { id: string; source: string; index: string } }>(
    '/api/jellyfin/subtitles/:id/:source/:index',
    { onRequest: auth },
    async (request, reply) => {
      if (!ensureEnabled(reply)) return reply;
      const { id, source } = request.params;
      const index = /^(\d{1,3})\.vtt$/.exec(request.params.index)?.[1];
      if (!JELLYFIN_ID_RE.test(id) || !JELLYFIN_ID_RE.test(source) || index === undefined) {
        return reply.code(400).send({ error: 'BAD_REQUEST', message: 'Subtítulo inválido' });
      }
      try {
        const res = await client.request(`/Videos/${id}/${source}/Subtitles/${index}/0/Stream.vtt`);
        if (!res.ok) return reply.code(res.status === 404 ? 404 : 502).send({ error: 'JELLYFIN_ERROR', message: 'Sin subtítulo' });
        reply.header('content-type', 'text/vtt; charset=utf-8').header('cache-control', 'private, max-age=3600');
        return await res.text();
      } catch (err) {
        return sendJellyfinError(reply, err, request);
      }
    },
  );

  return client;
}
