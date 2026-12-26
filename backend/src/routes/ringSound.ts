import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../auth.js';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { sniffRingAudio } from '../ringAudio.js';
import type { RingTone } from '../ringTone.js';
import { probeMedia } from '../stickerVideo.js';

/** Largest sound the admin can upload. */
export const RING_SOUND_MAX_BYTES = 5 * 1024 * 1024;
/** Longest sound accepted. Longer than the call itself: what does not fit is cut when it ends. */
export const RING_SOUND_MAX_SEC = 60;
/**
 * How long a «Llamar a todos» rings on the clients (the banner stops the sound after this, like
 * the Android notification, which expires at the same time: PushNotifications.RING_TIMEOUT_MS).
 */
export const RING_CALL_SEC = 45;
const NAME_MAX = 120;

/** Name of the admin's file, only to show it back in the settings. */
function cleanName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  return [...clean].slice(0, NAME_MAX).join('') || 'sonido';
}

/** WebM carries no length we read ourselves: ffprobe measures it (null when it cannot). */
async function probeDurationMs(config: AppConfig, data: Buffer): Promise<number | null> {
  const dir = await mkdtemp(join(tmpdir(), 'discord2-ring-'));
  try {
    const file = join(dir, 'sound.webm');
    await writeFile(file, data, { mode: 0o600 });
    const info = await probeMedia(config, file, Date.now() + 15_000);
    if (!info?.hasAudio || !(info.duration > 0)) return null;
    return Math.round(info.duration * 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The «Llamar a todos» sound, admin only (like the rest of the «Servidor» settings):
 * - `GET /api/ring-sound`: the uploaded sound (or null = the default ring), the URL it plays from and the limits.
 * - `PUT /api/ring-sound?name=…`: the file as the raw body. Its real type comes from its bytes, never from the name or
 *   the Content-Type; size and duration are limited. Replaces (and deletes) the previous one.
 * - `DELETE /api/ring-sound`: back to the default ring; the uploaded file is deleted.
 * Every ring carries the URL with a `?v=` of the current sound, so clients fetch the new one without reinstalling.
 */
export function registerRingSoundRoutes(app: FastifyInstance, db: DB, config: AppConfig, ring: RingTone): void {
  const admin = requireAdmin(db, config);

  const status = () => ({
    custom: ring.customInfo(),
    url: ring.audioUrl(),
    maxBytes: RING_SOUND_MAX_BYTES,
    maxSeconds: RING_SOUND_MAX_SEC,
    callSeconds: RING_CALL_SEC,
  });

  app.get('/api/ring-sound', { onRequest: admin }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return status();
  });

  app.delete('/api/ring-sound', { onRequest: admin }, async () => {
    await ring.clearCustom();
    return status();
  });

  app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: RING_SOUND_MAX_BYTES }, (_req, body, done) => done(null, body));

    scope.put<{ Querystring: { name?: string } }>(
      '/api/ring-sound',
      { onRequest: admin, bodyLimit: RING_SOUND_MAX_BYTES },
      async (request, reply) => {
        const body = request.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          return reply.code(400).send({ error: 'Envía el archivo de sonido.' });
        }
        const info = sniffRingAudio(body);
        if (!info) {
          return reply
            .code(400)
            .send({ error: 'No es un audio válido. Usa MP3, WAV, OGG, Opus, M4A/AAC, FLAC o WebM.' });
        }
        const durationMs = info.durationMs ?? (await probeDurationMs(config, body));
        if (durationMs === null) {
          return reply.code(400).send({ error: 'No se pudo medir la duración del audio. Prueba con MP3 u OGG.' });
        }
        if (durationMs > RING_SOUND_MAX_SEC * 1000) {
          return reply.code(400).send({ error: `El sonido dura más de ${RING_SOUND_MAX_SEC} s.` });
        }
        await ring.setCustom(body, { ext: info.ext, mime: info.mime, durationMs }, cleanName(request.query.name));
        return status();
      },
    );
  });
}
