import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { removeLivekitParticipant } from '../livekitNames.js';
import type { RoomHub } from '../ws/roomHub.js';
import { livekitRoomName } from './media.js';

/** Minimum time between two `POST /api/voice/leave` of the same session. */
export const VOICE_LEAVE_MIN_INTERVAL_MS = 5000;

/**
 * `POST /api/voice/leave`: la app Android lo manda desde el lado nativo cuando la quitan de recientes en plena
 * llamada (CallService.onTaskRemoved), porque el WebView muere sin colgar. Saca esta sesión de la presencia de voz
 * y al usuario de las salas de LiveKit al momento, salvo de las salas donde sigue desde otro dispositivo.
 */
export function registerVoiceRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
  hub: Pick<RoomHub, 'leaveVoiceSession'>,
  remove: typeof removeLivekitParticipant = removeLivekitParticipant,
): void {
  const auth = { onRequest: requireAuth(db, config) };
  // Each call asks LiveKit for its rooms and removes participants: at most one per session every few seconds.
  const lastLeave = new Map<string, number>();

  app.post('/api/voice/leave', auth, async (request, reply) => {
    const userId = request.user!.id;
    const now = Date.now();
    const last = lastLeave.get(request.sessionId!);
    if (last !== undefined && now - last < VOICE_LEAVE_MIN_INTERVAL_MS) {
      const waitSec = Math.ceil((VOICE_LEAVE_MIN_INTERVAL_MS - (now - last)) / 1000);
      return reply.code(429).header('retry-after', waitSec).send({ error: 'Too many requests', retryAfterSec: waitSec });
    }
    lastLeave.set(request.sessionId!, now);
    if (lastLeave.size > 1000) {
      for (const [k, t] of lastLeave) if (now - t >= VOICE_LEAVE_MIN_INTERVAL_MS) lastLeave.delete(k);
    }
    const elsewhere = hub.leaveVoiceSession(userId, request.sessionId!);
    const keepRooms = new Set([...elsewhere].map(livekitRoomName));
    let removed = 0;
    try {
      removed = await remove(config, db, userId, keepRooms);
    } catch (error) {
      request.log.warn({ err: error }, 'voice/leave: LiveKit no respondió');
    }
    return { ok: true, removed };
  });
}
