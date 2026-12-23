import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from './config.js';
import type { DB } from './db.js';

/**
 * Avisos push de la app Android por un servidor ntfy propio (sin Google/FCM ni cuentas de terceros).
 *
 * - Cada sesión de la app recibe un **tópico secreto** (`<prefijo><24 bytes aleatorios>`), que es la única
 *   «credencial» de lectura: el ntfy deja leer `<prefijo>*` a cualquiera, pero nadie puede adivinar el nombre.
 *   La app lo pide con su sesión (`POST /api/push/devices`) y no lleva ningún secreto dentro del APK.
 * - Solo el backend publica, con el token de un usuario de ntfy con permiso de escritura (`NTFY_TOKEN`).
 * - Cerrar la sesión borra su tópico (FK en `push_devices`), así que un móvil desconectado deja de recibir.
 * - No se avisa a quien ya está mirando la app: si tiene un cliente conectado y visible (la app Android dice
 *   cuándo pasa a segundo plano con `PUT /api/push/visibility`), lo ve en el propio chat.
 *
 * El contenido pasa por el ntfy propio (que lo guarda unas horas en caché para los móviles sin conexión).
 */

export type PushKind = 'mention' | 'reply' | 'everyone' | 'ring';

export interface PushMessage {
  kind: PushKind;
  title: string;
  body: string;
  /** Canal relacionado (para agrupar los avisos en el móvil). */
  channelId?: number;
}

/** Lo que necesita la app para suscribirse. */
export interface PushSubscription {
  server: string;
  topic: string;
}

const TOPIC_PREFIX_RE = /^[A-Za-z0-9_-]{0,16}$/;
const PUBLISH_TIMEOUT_MS = 5000;
/** ntfy recorta el mensaje; mejor cortar aquí con elegancia. */
export const PUSH_BODY_MAX = 180;

type FetchLike = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

export class PushNotifier {
  readonly enabled: boolean;
  private readonly prefix: string;
  /** Sesiones cuya app está en segundo plano (no cuentan como «mirando el chat»). Solo en memoria. */
  private readonly hidden = new Set<string>();
  private readonly topicOf;
  private readonly topicsOfUser;
  private readonly insert;
  private readonly remove;

  constructor(
    private readonly db: DB,
    private readonly config: Pick<AppConfig, 'push'>,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    this.enabled = Boolean(config.push.url && config.push.publicUrl);
    this.prefix = TOPIC_PREFIX_RE.test(config.push.topicPrefix) ? config.push.topicPrefix : 'd2_';
    this.topicOf = db.prepare('SELECT topic FROM push_devices WHERE session_id = ?');
    this.topicsOfUser = db.prepare('SELECT topic FROM push_devices WHERE user_id = ?');
    this.insert = db.prepare('INSERT INTO push_devices (session_id, user_id, topic, created_at) VALUES (?, ?, ?, ?)');
    this.remove = db.prepare('DELETE FROM push_devices WHERE session_id = ?');
  }

  /** Tópico de la sesión (se crea la primera vez). null si los avisos están desactivados. */
  registerDevice(userId: number, sessionId: string): PushSubscription | null {
    if (!this.enabled) return null;
    let row = this.topicOf.get(sessionId) as { topic: string } | undefined;
    if (!row) {
      const topic = `${this.prefix}${randomBytes(24).toString('base64url')}`;
      this.insert.run(sessionId, userId, topic, Date.now());
      row = { topic };
    }
    return { server: this.config.push.publicUrl!, topic: row.topic };
  }

  unregisterDevice(sessionId: string): void {
    this.remove.run(sessionId);
    this.hidden.delete(sessionId);
  }

  /** La app de esa sesión pasó a primer plano (`true`) o a segundo plano (`false`). */
  setVisible(sessionId: string, visible: boolean): void {
    if (visible) this.hidden.delete(sessionId);
    else this.hidden.add(sessionId);
  }

  isHidden(sessionId: string): boolean {
    return this.hidden.has(sessionId);
  }

  /**
   * Publica `message` en los tópicos de `userIds`, saltándose a quien `isActive` diga que está mirando la app.
   * Nunca lanza: un fallo de ntfy solo se registra. Devuelve cuántas publicaciones salieron bien.
   */
  async notify(userIds: Iterable<number>, message: PushMessage, isActive: (userId: number) => boolean): Promise<number> {
    if (!this.enabled) return 0;
    const topics: string[] = [];
    for (const userId of new Set(userIds)) {
      if (isActive(userId)) continue;
      for (const r of this.topicsOfUser.all(userId) as Array<{ topic: string }>) topics.push(r.topic);
    }
    const results = await Promise.all(topics.map((t) => this.publish(t, message)));
    return results.filter(Boolean).length;
  }

  private async publish(topic: string, message: PushMessage): Promise<boolean> {
    const tags = [`d2-${message.kind}`];
    if (message.channelId !== undefined) tags.push(`ch-${message.channelId}`);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.push.token) headers.Authorization = `Bearer ${this.config.push.token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUBLISH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${this.config.push.url}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          topic,
          title: message.title,
          message: message.body,
          tags,
          priority: message.kind === 'ring' ? 5 : 4,
        }),
        signal: controller.signal,
      });
      if (!res.ok) this.log.warn({ status: res.status }, 'ntfy rechazó un aviso push');
      return res.ok;
    } catch (err) {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'no se pudo publicar un aviso push');
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Texto del aviso: una línea, sin bloques de código, recortada. */
export function pushExcerpt(content: string, attachmentUrl: string | null): string {
  const text = content
    .replace(/```[\s\S]*?```/g, '[código]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return attachmentUrl ? '📎 Adjunto' : '';
  return text.length > PUSH_BODY_MAX ? `${text.slice(0, PUSH_BODY_MAX - 1)}…` : text;
}

/** Igual que `mentionsUser` del cliente (`frontend/src/utils/chatMarkdown.tsx`): `@nombre` fuera de código. */
export function mentionsName(text: string, name: string | null | undefined): boolean {
  if (!name || !text.includes('@')) return false;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(withoutCode);
}
