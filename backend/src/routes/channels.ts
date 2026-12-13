import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { avatarRef } from '../avatar.js';
import { type DB, userNameSql } from '../db.js';
import { requireAdmin, requireAuth } from '../auth.js';
import { NsfwGate } from '../nsfw.js';
import { MAX_PINS_PER_CHANNEL, getReactions, getReadStates, markChannelRead, getReplyPreview, type ReactionGroup, type ReplyPreview } from '../chatExtras.js';

export type ChannelType = 'text' | 'voice';

export interface Channel {
  id: number;
  name: string;
  type: ChannelType;
  position: number;
  /** Adult-content text channel: its content needs a one-time confirmation per user. */
  nsfw: boolean;
}

/** Error code sent while the user has not accepted a NSFW channel's warning. */
export const NSFW_NOT_ACCEPTED = 'NSFW_NOT_ACCEPTED';

export interface ChatMessage {
  id: number;
  channelId: number;
  userId: number;
  username: string;
  content: string;
  avatarUrl?: string | null;
  attachmentUrl?: string | null;
  createdAt: number;
  editedAt?: number | null;
  pinnedAt?: number | null;
  /** Id of the quoted message; `reply` is null when that original was deleted. */
  replyToId?: number | null;
  reply?: ReplyPreview | null;
  reactions?: ReactionGroup[];
}

export interface ChannelEvents {
  /** Called after a channel is created or deleted (e.g. to notify WS clients). */
  onChannelsChanged?: () => void;
}

const idParamSchema = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'integer', minimum: 1 } },
} as const;

// Control characters are not allowed in channel names.
export const MSG_COLUMNS = `m.id, m.channel_id AS channelId, m.user_id AS userId, ${userNameSql('u')} AS username, u.avatar_url AS avatarData, m.content, m.attachment_url AS attachmentUrl, m.created_at AS createdAt, m.edited_at AS editedAt, m.pinned_at AS pinnedAt, m.reply_to AS replyToId`;

type MessageRow = ChatMessage & { avatarData?: string | null };

/** Adds avatar ref, reply preview and reactions to raw message rows. */
export function hydrateMessages(db: DB, rows: MessageRow[]): ChatMessage[] {
  const reactions = getReactions(db, rows.map((r) => r.id));
  return rows.map(({ avatarData, ...m }) => ({
    ...m,
    avatarUrl: avatarRef(m.userId, avatarData),
    reply: getReplyPreview(db, m.replyToId),
    reactions: reactions.get(m.id) ?? [],
  }));
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type ChannelRow = Omit<Channel, 'nsfw'> & { nsfw: number };
const CHANNEL_COLUMNS = 'id, name, type, position, nsfw';
const toChannel = (row: ChannelRow): Channel => ({ ...row, nsfw: row.nsfw === 1 });

export function listChannels(db: DB): Channel[] {
  return (db.prepare(`SELECT ${CHANNEL_COLUMNS} FROM channels ORDER BY type, position, id`).all() as ChannelRow[]).map(toChannel);
}

export function registerChannelRoutes(
  app: FastifyInstance,
  db: DB,
  config: AppConfig,
  events: ChannelEvents = {},
): void {
  const auth = requireAuth(db, config);
  const admin = requireAdmin(db, config);

  const nsfw = new NsfwGate(db);
  const getChannelRow = db.prepare(`SELECT ${CHANNEL_COLUMNS} FROM channels WHERE id = ?`);
  const findChannel = (id: number): Channel | undefined => {
    const row = getChannelRow.get(id) as ChannelRow | undefined;
    return row ? toChannel(row) : undefined;
  };
  const setNsfw = db.prepare('UPDATE channels SET nsfw = ? WHERE id = ?');
  const findByNameType = db.prepare('SELECT id FROM channels WHERE name = ? AND type = ?');
  const nextPosition = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM channels WHERE type = ?');
  const insertChannel = db.prepare('INSERT INTO channels (name, type, position, created_at, nsfw) VALUES (?, ?, ?, ?, ?)');
  const deleteChannel = db.prepare('DELETE FROM channels WHERE id = ?');
  const messagesPage = db.prepare(`
    SELECT ${MSG_COLUMNS}
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ? AND m.id < ?
    ORDER BY m.id DESC
    LIMIT ?
  `);

  const pinsPage = db.prepare(`
    SELECT ${MSG_COLUMNS}
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.channel_id = ? AND m.pinned_at IS NOT NULL
    ORDER BY m.pinned_at DESC, m.id DESC
    LIMIT ?
  `);

  app.get('/api/channels', { preHandler: auth }, async () => ({ channels: listChannels(db) }));

  app.post<{ Body: { name: string; type: ChannelType; nsfw?: boolean } }>(
    '/api/channels',
    {
      preHandler: admin,
      schema: {
        body: {
          type: 'object',
          required: ['name', 'type'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 64 },
            type: { type: 'string', enum: ['text', 'voice'] },
            nsfw: { type: 'boolean' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      const { type } = request.body;
      const isNsfw = request.body.nsfw === true;
      if (!name || CONTROL_CHARS.test(name)) {
        return reply.code(400).send({ error: 'Invalid channel name' });
      }
      if (isNsfw && type !== 'text') {
        return reply.code(400).send({ error: 'Only text channels can be NSFW' });
      }

      const create = db.transaction((): Channel | null => {
        if (findByNameType.get(name, type)) return null;
        const { p } = nextPosition.get(type) as { p: number };
        const id = Number(insertChannel.run(name, type, p, Date.now(), isNsfw ? 1 : 0).lastInsertRowid);
        return { id, name, type, position: p, nsfw: isNsfw };
      });
      const channel = create();
      if (!channel) return reply.code(409).send({ error: 'Channel already exists' });

      events.onChannelsChanged?.();
      return reply.code(201).send({ channel });
    },
  );

  // Edit an existing channel. Today only the NSFW flag of text channels can change.
  app.patch<{ Params: { id: number }; Body: { nsfw: boolean } }>(
    '/api/channels/:id',
    {
      preHandler: admin,
      schema: {
        params: idParamSchema,
        body: {
          type: 'object',
          required: ['nsfw'],
          properties: { nsfw: { type: 'boolean' } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const channel = findChannel(request.params.id);
      if (!channel) return reply.code(404).send({ error: 'Channel not found' });
      if (channel.type !== 'text') return reply.code(400).send({ error: 'Only text channels can be NSFW' });
      const next = request.body.nsfw;
      if (next !== channel.nsfw) {
        db.transaction(() => {
          setNsfw.run(next ? 1 : 0, channel.id);
          // Marking it again asks everyone again: earlier confirmations were for another context.
          if (next) nsfw.clear(channel.id);
        })();
        events.onChannelsChanged?.();
      }
      return { channel: { ...channel, nsfw: next } };
    },
  );

  // NSFW confirmations of the current user (ids of the NSFW channels already accepted).
  app.get('/api/channels/nsfw-acks', { preHandler: auth }, async (request) => ({
    channelIds: nsfw.acceptedChannels(request.user!.id),
  }));

  app.put<{ Params: { id: number } }>(
    '/api/channels/:id/nsfw-ack',
    { preHandler: auth, schema: { params: idParamSchema } },
    async (request, reply) => {
      const channel = findChannel(request.params.id);
      if (!channel || channel.type !== 'text') return reply.code(404).send({ error: 'Channel not found' });
      if (!channel.nsfw) return reply.code(400).send({ error: 'Channel is not NSFW' });
      nsfw.accept(request.user!.id, channel.id);
      return { channelId: channel.id, accepted: true };
    },
  );

  app.delete<{ Params: { id: number } }>(
    '/api/channels/:id',
    { preHandler: admin, schema: { params: idParamSchema } },
    async (request, reply) => {
      const result = deleteChannel.run(request.params.id);
      if (result.changes === 0) return reply.code(404).send({ error: 'Channel not found' });
      events.onChannelsChanged?.();
      return reply.send({ ok: true });
    },
  );

  app.get<{ Params: { id: number }; Querystring: { limit: number; before?: number } }>(
    '/api/channels/:id/messages',
    {
      preHandler: auth,
      schema: {
        params: idParamSchema,
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            before: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const channel = findChannel(request.params.id);
      if (!channel) return reply.code(404).send({ error: 'Channel not found' });
      if (!nsfw.canView(request.user!.id, channel.id)) {
        return reply.code(403).send({ error: 'Confirm the NSFW warning first', code: NSFW_NOT_ACCEPTED });
      }
      const { limit, before } = request.query;
      const rows = messagesPage.all(channel.id, before ?? Number.MAX_SAFE_INTEGER, limit) as MessageRow[];
      return { messages: hydrateMessages(db, rows).reverse() };
    },
  );

  app.get('/api/channels/reads', { preHandler: auth }, async (request) => ({
    reads: getReadStates(db, request.user!.id),
  }));

  const latestMessageId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE channel_id = ?');
  app.put<{ Params: { id: number }; Body: { messageId: number } }>(
    '/api/channels/:id/read',
    {
      preHandler: auth,
      schema: {
        params: idParamSchema,
        body: {
          type: 'object',
          required: ['messageId'],
          properties: { messageId: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      const channel = findChannel(request.params.id);
      if (!channel || channel.type !== 'text') return reply.code(404).send({ error: 'Channel not found' });
      // Any id up to the channel's latest message will do (the one read may have been deleted since).
      const { messageId } = request.body;
      const latest = (latestMessageId.get(channel.id) as { id: number }).id;
      if (messageId > latest) return reply.code(400).send({ error: 'Unknown message' });
      const lastReadId = markChannelRead(db, request.user!.id, channel.id, messageId);
      return { channelId: channel.id, lastReadId };
    },
  );

  app.get<{ Params: { id: number } }>(
    '/api/channels/:id/pins',
    { preHandler: auth, schema: { params: idParamSchema } },
    async (request, reply) => {
      const channel = findChannel(request.params.id);
      if (!channel) return reply.code(404).send({ error: 'Channel not found' });
      if (!nsfw.canView(request.user!.id, channel.id)) {
        return reply.code(403).send({ error: 'Confirm the NSFW warning first', code: NSFW_NOT_ACCEPTED });
      }
      const rows = pinsPage.all(channel.id, MAX_PINS_PER_CHANNEL) as MessageRow[];
      return { messages: hydrateMessages(db, rows) };
    },
  );
}
