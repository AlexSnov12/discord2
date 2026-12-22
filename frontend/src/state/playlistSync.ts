import type { PlaylistItem, PlaylistState } from '../types/discord.js';

/**
 * Incremental playlist sync (`playlist:patch`), protocol version 1.
 *
 * The server announces it in `hello` (`playlistPatch: 1`); the client answers `playlist:caps`
 * and from then on gets `playlist:patch` messages (a list of ops plus the playback fields)
 * instead of the whole queue on every play, pause or resolved title. Each message carries a
 * revision `rev`; the full `playlist:state` sets it and every patch must be exactly the next one.
 * On a gap the client asks for `playlist:sync` and ignores patches until the full state arrives.
 * Older servers never announce it, so the client keeps using `playlist:state` as before.
 */
export const PLAYLIST_PATCH_VERSION = 1;

type RawItem = Record<string, unknown>;

export type PlaylistOp =
  | { op: 'add'; items: RawItem[] }
  | { op: 'remove'; id: number | string }
  | { op: 'move'; id: number | string; toIndex: number }
  | { op: 'order'; ids: Array<number | string> }
  | { op: 'update'; id: number | string; title?: string; addedBy?: string | null }
  | { op: 'clear' };

export type PlaylistStep =
  | { kind: 'full' }
  | { kind: 'patch'; ops: PlaylistOp[]; playback: Partial<PlaylistState> }
  | { kind: 'resync' }
  | { kind: 'ignore' };

/** Revision bookkeeping for one socket (a new socket always starts from a full state). */
const lastRev = new WeakMap<object, number | null>();

/**
 * Decides what to do with a `playlist:state` / `playlist:patch` received on `socket`.
 * Full states from servers without revisions are always accepted.
 */
export function receivePlaylistMessage(socket: object, data: Record<string, unknown>): PlaylistStep {
  if (data.type === 'playlist:state') {
    lastRev.set(socket, typeof data.rev === 'number' ? data.rev : null);
    return { kind: 'full' };
  }
  const rev = typeof data.rev === 'number' ? data.rev : NaN;
  const prev = lastRev.get(socket);
  if (prev === undefined || prev === null) return { kind: 'ignore' }; // waiting for a full state
  if (rev !== prev + 1 || !Array.isArray(data.ops)) {
    lastRev.set(socket, null);
    return { kind: 'resync' };
  }
  lastRev.set(socket, rev);
  const playback = data.playback && typeof data.playback === 'object' ? (data.playback as Partial<PlaylistState>) : {};
  return { kind: 'patch', ops: data.ops as PlaylistOp[], playback };
}

/**
 * Applies a patch to the current state. `normalizeItems` turns raw server items into
 * PlaylistItem (the same normalizer used for full states).
 */
export function applyPlaylistPatch(
  prev: PlaylistState,
  step: Extract<PlaylistStep, { kind: 'patch' }>,
  normalizeItems: (items: RawItem[]) => PlaylistItem[],
): PlaylistState {
  let queue = prev.queue;
  for (const op of step.ops) {
    switch (op?.op) {
      case 'add':
        queue = [...queue, ...normalizeItems(Array.isArray(op.items) ? op.items : [])];
        break;
      case 'remove':
        queue = queue.filter((item) => item.id !== op.id);
        break;
      case 'move': {
        const from = queue.findIndex((item) => item.id === op.id);
        if (from === -1) break;
        const next = [...queue];
        const [moved] = next.splice(from, 1);
        next.splice(Math.max(0, Math.min(op.toIndex, next.length)), 0, moved!);
        queue = next;
        break;
      }
      case 'order': {
        const byId = new Map(queue.map((item) => [item.id, item]));
        queue = op.ids.map((id) => byId.get(id)).filter((item): item is PlaylistItem => item !== undefined);
        break;
      }
      case 'update':
        queue = queue.map((item) => {
          if (item.id !== op.id) return item;
          const next = { ...item };
          if (typeof op.title === 'string') next.title = op.title;
          if (typeof op.addedBy === 'string') next.addedBy = op.addedBy;
          return next;
        });
        break;
      case 'clear':
        queue = [];
        break;
      default:
        break;
    }
  }
  const p = step.playback;
  return {
    queue,
    currentIndex: typeof p.currentIndex === 'number' ? p.currentIndex : prev.currentIndex,
    isPlaying: typeof p.isPlaying === 'boolean' ? p.isPlaying : prev.isPlaying,
    positionSec: typeof p.positionSec === 'number' ? p.positionSec : prev.positionSec,
    updatedAtMs: typeof p.updatedAtMs === 'number' ? p.updatedAtMs : prev.updatedAtMs,
  };
}
