import type { FastifyInstance } from 'fastify';
import { requireAuth } from '../auth.js';
import { ClientLogStore, MAX_BATCH_BYTES } from '../clientLogs.js';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';

/** How often the apps send what they gathered (they also send at once after an error). */
export const CLIENT_LOGS_FLUSH_SEC = 30;

/**
 * Technical logs from the apps (clientLogs.ts):
 * - `GET /api/client-logs/config`: whether this server takes them, how often to send them and how long they are kept
 *   (the apps show it to the user).
 * - `POST /api/client-logs`: `{ client: { platform, version, os }, events: [...] }`. 204 when stored (even partly);
 *   404 when the server has them turned off (the app stops sending).
 */
export function registerClientLogRoutes(app: FastifyInstance, db: DB, config: AppConfig, store?: ClientLogStore): void {
  const auth = requireAuth(db, config);
  const settings = config.clientLogs;
  const logs = store ?? new ClientLogStore(settings);

  app.get('/api/client-logs/config', { onRequest: auth }, async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { enabled: settings.enabled, flushSec: CLIENT_LOGS_FLUSH_SEC, retentionDays: settings.retentionDays };
  });

  app.post('/api/client-logs', { onRequest: auth, bodyLimit: MAX_BATCH_BYTES }, async (request, reply) => {
    if (!settings.enabled) return reply.code(404).send({ error: 'Los registros de diagnóstico están desactivados' });
    try {
      await logs.add(request.user!.id, request.body);
    } catch (err) {
      request.log.warn({ err }, 'client logs: could not store a batch');
    }
    return reply.code(204).send();
  });
}
