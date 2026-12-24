import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DB } from '../db.js';
import { requireAdmin } from '../auth.js';
import { BRAND_TAGLINE_MAX, getBrand, saveBrand, validateBrand, type Brand } from '../brand.js';

export interface BrandRouteHooks {
  /** Called after the admin saves a new brand (the hub broadcasts `brand:updated`). */
  onBrandChanged?: (brand: Brand) => void;
}

/**
 * `GET /api/brand` is public (the login screen and the desktop shell read it before signing in);
 * `PUT /api/brand` is admin only and only changes the tagline (the name is always «Concord»).
 */
export function registerBrandRoutes(app: FastifyInstance, db: DB, config: AppConfig, hooks: BrandRouteHooks = {}): void {
  app.get('/api/brand', async (_request, reply) => {
    reply.header('Cache-Control', 'no-cache');
    return getBrand(db);
  });

  app.put<{ Body: { tagline?: string } }>(
    '/api/brand',
    {
      onRequest: requireAdmin(db, config),
      schema: {
        body: {
          type: 'object',
          properties: {
            // Generous raw limit; the real one is checked after trimming in validateBrand.
            tagline: { type: 'string', maxLength: BRAND_TAGLINE_MAX * 4 },
          },
        },
      },
    },
    async (request, reply) => {
      const result = validateBrand(request.body ?? {}, getBrand(db));
      if (!result.ok) return reply.code(400).send({ error: result.error });
      saveBrand(db, result.brand);
      hooks.onBrandChanged?.(result.brand);
      return result.brand;
    },
  );
}
