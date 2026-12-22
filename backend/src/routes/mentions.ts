import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { getEveryoneWords, saveEveryoneWords, takenMentionNames, validateEveryoneWords } from '../mentions.js';

export interface MentionRouteHooks {
  /** Called after the admin saves new words (the hub broadcasts `mentions:updated`). */
  onEveryoneWordsChanged?: (words: string[]) => void;
}

/** Words that mention everyone: read by any signed-in user, changed by the admin. */
export function registerMentionRoutes(app: FastifyInstance, db: DB, config: AppConfig, hooks: MentionRouteHooks = {}): void {
  app.get('/api/mentions', { preHandler: requireAuth(db, config) }, async () => ({ everyone: getEveryoneWords(db) }));

  app.put<{ Body: { everyone?: unknown } }>(
    '/api/mentions',
    {
      preHandler: requireAdmin(db, config),
      schema: { body: { type: 'object', required: ['everyone'], properties: { everyone: { type: 'array', maxItems: 50 } } } },
    },
    async (request, reply) => {
      const result = validateEveryoneWords(request.body.everyone, takenMentionNames(db));
      if (!result.ok) return reply.code(400).send({ error: result.error });
      saveEveryoneWords(db, result.words);
      hooks.onEveryoneWordsChanged?.(result.words);
      return { everyone: result.words };
    },
  );
}
