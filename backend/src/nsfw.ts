import type { DB } from './db.js';

/**
 * NSFW text channels: each user confirms the adult-content warning once per channel.
 * The confirmation lives on the server (`nsfw_acks`) so it is valid on every device, and so
 * the server can withhold the channel's messages (REST and WebSocket) until it exists.
 */
export class NsfwGate {
  private readonly isNsfwStmt;
  private readonly hasAckStmt;
  private readonly insertAckStmt;
  private readonly listAcksStmt;
  private readonly ackUsersStmt;
  private readonly clearAcksStmt;

  constructor(db: DB) {
    this.isNsfwStmt = db.prepare("SELECT nsfw FROM channels WHERE id = ? AND type = 'text'");
    this.hasAckStmt = db.prepare('SELECT 1 FROM nsfw_acks WHERE user_id = ? AND channel_id = ?');
    this.insertAckStmt = db.prepare(
      'INSERT OR IGNORE INTO nsfw_acks (user_id, channel_id, accepted_at) VALUES (?, ?, ?)',
    );
    this.listAcksStmt = db.prepare(
      'SELECT a.channel_id AS channelId FROM nsfw_acks a JOIN channels c ON c.id = a.channel_id WHERE a.user_id = ? AND c.nsfw = 1 ORDER BY a.channel_id',
    );
    this.ackUsersStmt = db.prepare('SELECT user_id AS userId FROM nsfw_acks WHERE channel_id = ?');
    this.clearAcksStmt = db.prepare('DELETE FROM nsfw_acks WHERE channel_id = ?');
  }

  isNsfw(channelId: number): boolean {
    const row = this.isNsfwStmt.get(channelId) as { nsfw: number } | undefined;
    return row?.nsfw === 1;
  }

  /** True when the user may see the channel's content (not NSFW, or warning accepted). */
  canView(userId: number, channelId: number): boolean {
    return !this.isNsfw(channelId) || this.hasAckStmt.get(userId, channelId) !== undefined;
  }

  accept(userId: number, channelId: number): void {
    this.insertAckStmt.run(userId, channelId, Date.now());
  }

  /** NSFW channels this user has already accepted. */
  acceptedChannels(userId: number): number[] {
    return (this.listAcksStmt.all(userId) as Array<{ channelId: number }>).map((r) => r.channelId);
  }

  /** Users allowed to receive the channel's live events; null means everyone (not NSFW). */
  audience(channelId: number): Set<number> | null {
    if (!this.isNsfw(channelId)) return null;
    return new Set((this.ackUsersStmt.all(channelId) as Array<{ userId: number }>).map((r) => r.userId));
  }

  /** Forgets every confirmation of a channel (used when it is marked NSFW again). */
  clear(channelId: number): void {
    this.clearAcksStmt.run(channelId);
  }
}
