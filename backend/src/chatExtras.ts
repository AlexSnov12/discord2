import { type DB, userNameSql } from './db.js';

/** Limits (conservative; friends-sized server). */
export const MAX_DISTINCT_REACTIONS = 20;
export const MAX_REACTIONS_PER_USER = 5;
export const MAX_PINS_PER_CHANNEL = 50;
export const REACTION_COOLDOWN_MS = 250;
const MAX_EMOJI_UNITS = 16;
const REPLY_SNIPPET_LENGTH = 140;

const EMOJI_CHARS = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|‍|️|⃣|[0-9#*])+$/u;
const EMOJI_HAS_SYMBOL = /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u;

/** True for a short string made only of emoji building blocks (and containing a real emoji). */
export function isValidEmoji(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_EMOJI_UNITS &&
    EMOJI_CHARS.test(value) &&
    EMOJI_HAS_SYMBOL.test(value)
  );
}

export interface ReactionGroup {
  /** Emoji character, or `sticker:<id>`. */
  key: string;
  emoji?: string;
  stickerId?: string;
  users: Array<{ id: number; username: string }>;
}

export interface ReplyPreview {
  id: number;
  userId: number;
  username: string;
  content: string;
  hasAttachment: boolean;
}

/** Reactions of several messages, grouped by reaction in the order they were first added. */
export function getReactions(db: DB, messageIds: number[]): Map<number, ReactionGroup[]> {
  const result = new Map<number, ReactionGroup[]>();
  if (messageIds.length === 0) return result;
  const rows = db
    .prepare(
      `SELECT r.message_id AS messageId, r.reaction_key AS key, r.sticker_id AS stickerId, r.user_id AS userId, ${userNameSql('u')} AS username
       FROM message_reactions r JOIN users u ON u.id = r.user_id
       WHERE r.message_id IN (${messageIds.map(() => '?').join(',')})
       ORDER BY r.created_at, r.rowid`,
    )
    .all(...messageIds) as Array<{ messageId: number; key: string; stickerId: string | null; userId: number; username: string }>;
  for (const row of rows) {
    const groups = result.get(row.messageId) ?? [];
    let group = groups.find((g) => g.key === row.key);
    if (!group) {
      group = { key: row.key, ...(row.stickerId ? { stickerId: row.stickerId } : { emoji: row.key }), users: [] };
      groups.push(group);
    }
    group.users.push({ id: row.userId, username: row.username });
    result.set(row.messageId, groups);
  }
  return result;
}

export function getReplyPreview(db: DB, id: number | null | undefined): ReplyPreview | null {
  if (!id) return null;
  const row = db
    .prepare(
      `SELECT m.id, m.user_id AS userId, ${userNameSql('u')} AS username, m.content, m.attachment_url IS NOT NULL AS hasAttachment
       FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`,
    )
    .get(id) as { id: number; userId: number; username: string; content: string; hasAttachment: number } | undefined;
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    username: row.username,
    content: row.content.slice(0, REPLY_SNIPPET_LENGTH),
    hasAttachment: row.hasAttachment === 1,
  };
}

/** Unread counts stop here: the badge shows "99+" anyway. */
export const MAX_UNREAD_COUNT = 100;

/**
 * Moves a user's read marker in a channel forward (never back) to `messageId`.
 * Returns the marker now stored.
 */
export function markChannelRead(db: DB, userId: number, channelId: number, messageId: number): number {
  db.prepare(
    `INSERT INTO channel_reads (user_id, channel_id, last_read_id, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, channel_id) DO UPDATE SET
       last_read_id = MAX(last_read_id, excluded.last_read_id),
       updated_at = excluded.updated_at`,
  ).run(userId, channelId, messageId, Date.now());
  const row = db
    .prepare('SELECT last_read_id AS id FROM channel_reads WHERE user_id = ? AND channel_id = ?')
    .get(userId, channelId) as { id: number };
  return row.id;
}

export interface ChannelReadState {
  channelId: number;
  lastReadId: number;
  /** Messages from others after the marker, capped at MAX_UNREAD_COUNT. */
  unread: number;
}

/**
 * Read state of every text channel for a user. A channel without a marker yet counts as read
 * up to its latest message (and that marker is stored), so nobody starts with old history unread.
 */
export function getReadStates(db: DB, userId: number): ChannelReadState[] {
  const channels = db.prepare("SELECT id FROM channels WHERE type = 'text'").all() as Array<{ id: number }>;
  const getMarker = db.prepare('SELECT last_read_id AS id FROM channel_reads WHERE user_id = ? AND channel_id = ?');
  const lastId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE channel_id = ?');
  const countUnread = db.prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT 1 FROM messages WHERE channel_id = ? AND id > ? AND user_id != ? LIMIT ${MAX_UNREAD_COUNT}
     )`,
  );
  return db.transaction(() =>
    channels.map(({ id }) => {
      const marker = getMarker.get(userId, id) as { id: number } | undefined;
      if (!marker) {
        const latest = (lastId.get(id) as { id: number }).id;
        return { channelId: id, lastReadId: markChannelRead(db, userId, id, latest), unread: 0 };
      }
      const { n } = countUnread.get(id, marker.id, userId) as { n: number };
      return { channelId: id, lastReadId: marker.id, unread: n };
    }),
  )();
}
