import { describe, expect, it } from 'vitest';
import { applyPlaylistPatch, receivePlaylistMessage, type PlaylistStep } from '../src/state/playlistSync';
import type { PlaylistItem, PlaylistState } from '../src/types/discord';

const items = (raw: Array<Record<string, unknown>>): PlaylistItem[] =>
  raw.map((r) => ({ id: r.id as number, url: String(r.url), title: String(r.title ?? r.url) }));

const base: PlaylistState = {
  queue: items([
    { id: 1, url: 'u1', title: 'uno' },
    { id: 2, url: 'u2', title: 'dos' },
    { id: 3, url: 'u3', title: 'tres' },
  ]),
  currentIndex: 0,
  isPlaying: false,
  positionSec: 0,
  updatedAtMs: 1000,
};

const patch = (ops: unknown[], playback: Partial<PlaylistState> = {}) =>
  ({ kind: 'patch', ops, playback }) as Extract<PlaylistStep, { kind: 'patch' }>;

describe('playlist sync: revisions', () => {
  it('accepts consecutive patches after a full state and asks again after a gap', () => {
    const socket = {};
    expect(receivePlaylistMessage(socket, { type: 'playlist:patch', rev: 1, ops: [] }).kind).toBe('ignore');
    expect(receivePlaylistMessage(socket, { type: 'playlist:state', rev: 5 }).kind).toBe('full');
    expect(receivePlaylistMessage(socket, { type: 'playlist:patch', rev: 6, ops: [] }).kind).toBe('patch');
    expect(receivePlaylistMessage(socket, { type: 'playlist:patch', rev: 8, ops: [] }).kind).toBe('resync');
    // Until the next full state, patches are ignored.
    expect(receivePlaylistMessage(socket, { type: 'playlist:patch', rev: 9, ops: [] }).kind).toBe('ignore');
    expect(receivePlaylistMessage(socket, { type: 'playlist:state', rev: 9 }).kind).toBe('full');
    expect(receivePlaylistMessage(socket, { type: 'playlist:patch', rev: 10, ops: [] }).kind).toBe('patch');
  });

  it('keeps each socket apart and accepts full states from servers without revisions', () => {
    const a = {};
    const b = {};
    receivePlaylistMessage(a, { type: 'playlist:state', rev: 1 });
    expect(receivePlaylistMessage(b, { type: 'playlist:patch', rev: 2, ops: [] }).kind).toBe('ignore');
    expect(receivePlaylistMessage(b, { type: 'playlist:state' }).kind).toBe('full');
  });
});

describe('playlist sync: applying ops', () => {
  it('adds, updates and removes', () => {
    const next = applyPlaylistPatch(
      base,
      patch(
        [
          { op: 'add', items: [{ id: 4, url: 'u4' }] },
          { op: 'update', id: 4, title: 'cuatro' },
          { op: 'update', id: 1, addedBy: 'ana' },
          { op: 'remove', id: 2 },
        ],
        { currentIndex: 1, isPlaying: true, positionSec: 3, updatedAtMs: 2000 },
      ),
      items,
    );
    expect(next.queue.map((i) => i.title)).toEqual(['uno', 'tres', 'cuatro']);
    expect(next.queue[0]!.addedBy).toBe('ana');
    expect(next).toMatchObject({ currentIndex: 1, isPlaying: true, positionSec: 3, updatedAtMs: 2000 });
    expect(base.queue).toHaveLength(3); // never mutates the previous state
  });

  it('moves, reorders and clears', () => {
    expect(applyPlaylistPatch(base, patch([{ op: 'move', id: 3, toIndex: 0 }]), items).queue.map((i) => i.id)).toEqual([3, 1, 2]);
    expect(applyPlaylistPatch(base, patch([{ op: 'order', ids: [2, 3, 1] }]), items).queue.map((i) => i.id)).toEqual([2, 3, 1]);
    const cleared = applyPlaylistPatch(base, patch([{ op: 'clear' }], { currentIndex: -1 }), items);
    expect(cleared.queue).toEqual([]);
    expect(cleared.currentIndex).toBe(-1);
  });

  it('keeps the queue object when only playback changes', () => {
    const next = applyPlaylistPatch(base, patch([], { isPlaying: true }), items);
    expect(next.queue).toBe(base.queue);
    expect(next.isPlaying).toBe(true);
  });
});
