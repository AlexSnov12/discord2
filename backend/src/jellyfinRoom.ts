/**
 * Shared state of the «Cine (Jellyfin)» activity: the title on screen, its clock (same model as
 * the playlist: position at `updatedAtMs` + whether it runs) and the queue of what comes next.
 * Kept in memory like the rest of the activity: a backend restart clears it.
 */
import type { JellyfinItem } from './jellyfin.js';

export const MAX_JELLYFIN_QUEUE = 200;
/** An `ended` report counts only this close to the end (stale reports from slow clients are ignored). */
const ENDED_SLACK_SEC = 10;

export type JellyfinNowPlaying = Pick<
  JellyfinItem,
  'id' | 'name' | 'type' | 'seriesName' | 'seasonName' | 'indexNumber' | 'parentIndexNumber' | 'productionYear' | 'runtimeSec' | 'hasImage'
>;

export interface JellyfinQueueItem extends JellyfinNowPlaying {
  /** Unique per queue entry (the same title may be queued twice). */
  queueId: number;
  addedBy: string;
}

export interface JellyfinState {
  item: JellyfinNowPlaying | null;
  isPlaying: boolean;
  positionSec: number;
  updatedAtMs: number;
  /** Who picked the current title. */
  startedBy: string | null;
  queue: JellyfinQueueItem[];
}

export interface JellyfinActor {
  id: number;
  username: string;
  isAdmin: boolean;
}

export class JellyfinRoomError extends Error {
  constructor(
    readonly code: 'INVALID_ACTION' | 'NOT_FOUND' | 'FORBIDDEN' | 'QUEUE_FULL',
    message: string,
  ) {
    super(message);
  }
}

function nowPlaying(item: JellyfinNowPlaying): JellyfinNowPlaying {
  const { id, name, type, seriesName, seasonName, indexNumber, parentIndexNumber, productionYear, runtimeSec, hasImage } = item;
  return { id, name, type, seriesName, seasonName, indexNumber, parentIndexNumber, productionYear, runtimeSec, hasImage };
}

export class JellyfinRoom {
  readonly state: JellyfinState = {
    item: null,
    isPlaying: false,
    positionSec: 0,
    updatedAtMs: Date.now(),
    startedBy: null,
    queue: [],
  };
  /** Who added each queue entry (user id), for remove permissions; not sent to clients. */
  private owners = new Map<number, number>();
  private seq = 0;

  constructor(private readonly now: () => number = Date.now) {}

  position(at = this.now()): number {
    const s = this.state;
    return s.isPlaying ? s.positionSec + (at - s.updatedAtMs) / 1000 : s.positionSec;
  }

  private clamp(sec: number): number {
    const max = this.state.item?.runtimeSec;
    return max ? Math.min(Math.max(0, sec), max) : Math.max(0, sec);
  }

  /** Puts a title on screen and starts it for everyone at 0. */
  start(item: JellyfinNowPlaying, startedBy: string): void {
    Object.assign(this.state, { item: nowPlaying(item), isPlaying: true, positionSec: 0, updatedAtMs: this.now(), startedBy });
  }

  stop(): void {
    Object.assign(this.state, { item: null, isPlaying: false, positionSec: 0, updatedAtMs: this.now(), startedBy: null });
  }

  play(positionSec?: number): void {
    this.requireItem();
    const now = this.now();
    Object.assign(this.state, { isPlaying: true, positionSec: this.clamp(positionSec ?? this.position(now)), updatedAtMs: now });
  }

  pause(positionSec?: number): void {
    this.requireItem();
    const now = this.now();
    Object.assign(this.state, { isPlaying: false, positionSec: this.clamp(positionSec ?? this.position(now)), updatedAtMs: now });
  }

  seek(positionSec: number): void {
    this.requireItem();
    Object.assign(this.state, { positionSec: this.clamp(positionSec), updatedAtMs: this.now() });
  }

  /** Adds titles at the end of the queue (as many as fit). Returns how many went in. */
  enqueue(items: JellyfinNowPlaying[], actor: JellyfinActor): number {
    const room = MAX_JELLYFIN_QUEUE - this.state.queue.length;
    if (room <= 0) throw new JellyfinRoomError('QUEUE_FULL', 'La cola está llena');
    const accepted = items.slice(0, room);
    for (const item of accepted) {
      const queueId = ++this.seq;
      this.state.queue.push({ ...nowPlaying(item), queueId, addedBy: actor.username });
      this.owners.set(queueId, actor.id);
    }
    // Nothing on screen: the first queued title starts right away.
    if (!this.state.item && this.state.queue.length > 0) this.next(actor.username);
    return accepted.length;
  }

  remove(queueId: number, actor: JellyfinActor): void {
    const index = this.indexOf(queueId);
    if (!actor.isAdmin && this.owners.get(queueId) !== actor.id) {
      throw new JellyfinRoomError('FORBIDDEN', 'Solo quien lo añadió o un admin puede quitarlo');
    }
    this.state.queue.splice(index, 1);
    this.owners.delete(queueId);
  }

  move(queueId: number, toIndex: number): void {
    const from = this.indexOf(queueId);
    if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= this.state.queue.length) {
      throw new JellyfinRoomError('INVALID_ACTION', 'Posición inválida');
    }
    const [moved] = this.state.queue.splice(from, 1);
    this.state.queue.splice(toIndex, 0, moved!);
  }

  clear(): void {
    this.state.queue = [];
    this.owners.clear();
  }

  /** Plays one queued entry now; it leaves the queue. */
  playQueued(queueId: number, startedBy: string): void {
    const index = this.indexOf(queueId);
    const [entry] = this.state.queue.splice(index, 1);
    this.owners.delete(queueId);
    this.start(entry!, entry!.addedBy || startedBy);
  }

  /** Moves on to the first queued title, or stops when the queue is empty. */
  next(startedBy: string): void {
    const entry = this.state.queue.shift();
    if (!entry) {
      this.stop();
      return;
    }
    this.owners.delete(entry.queueId);
    this.start(entry, entry.addedBy || startedBy);
  }

  /**
   * A viewer's player reached the end of `itemId`. Every viewer reports it: only the first report
   * for the title on screen, near its end, advances the queue; the rest are no-ops.
   * Returns whether the state changed.
   */
  ended(itemId: string, reporter: string): boolean {
    const s = this.state;
    if (!s.item || s.item.id !== itemId) return false;
    const runtime = s.item.runtimeSec;
    if (runtime && this.position() < runtime - ENDED_SLACK_SEC) return false;
    if (s.queue.length > 0) {
      this.next(reporter);
    } else {
      Object.assign(s, { isPlaying: false, positionSec: runtime ?? this.position(), updatedAtMs: this.now() });
    }
    return true;
  }

  private requireItem(): void {
    if (!this.state.item) throw new JellyfinRoomError('INVALID_ACTION', 'No hay nada en pantalla');
  }

  private indexOf(queueId: number): number {
    const index = this.state.queue.findIndex((q) => q.queueId === queueId);
    if (index === -1) throw new JellyfinRoomError('NOT_FOUND', 'Ya no está en la cola');
    return index;
  }
}
