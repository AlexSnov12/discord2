import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAuth } from '../auth.js';
import type { PushNotifier } from '../push.js';

/**
 * Avisos push de la app Android (ver `push.ts`):
 * - `GET /api/push/config` → `{ enabled }`.
 * - `POST /api/push/devices` → `{ server, topic }`: el tópico secreto de esta sesión (se crea la primera vez).
 * - `DELETE /api/push/devices/current`: deja de avisar a esta sesión.
 * - `PUT /api/push/visibility` `{ visible }`: la app pasó a primer o segundo plano (en segundo plano sí se avisa).
 */
export function registerPushRoutes(app: FastifyInstance, db: DB, config: AppConfig, push: PushNotifier): void {
  const auth = { onRequest: requireAuth(db, config) };

  app.get('/api/push/config', auth, async () => ({ enabled: push.enabled }));

  app.post('/api/push/devices', auth, async (request, reply) => {
    const sub = push.registerDevice(request.user!.id, request.sessionId!);
    if (!sub) return reply.code(503).send({ error: 'Push notifications are not configured on this server' });
    return sub;
  });

  app.delete('/api/push/devices/current', auth, async (request) => {
    push.unregisterDevice(request.sessionId!);
    return { ok: true };
  });

  app.put<{ Body: { visible: boolean } }>(
    '/api/push/visibility',
    {
      ...auth,
      schema: {
        body: { type: 'object', required: ['visible'], properties: { visible: { type: 'boolean' } }, additionalProperties: false },
      },
    },
    async (request) => {
      push.setVisible(request.sessionId!, request.body.visible);
      return { ok: true };
    },
  );
}
