import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import { removeLivekitParticipant } from '../livekitNames.js';
import type { RoomHub } from '../ws/roomHub.js';
import { livekitRoomName } from './media.js';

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

  app.post('/api/voice/leave', auth, async (request) => {
    const userId = request.user!.id;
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
