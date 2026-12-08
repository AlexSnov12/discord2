import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VersionTracker,
  batchBySize,
  dataUrlToBlob,
  imageFileIds,
  incomingWins,
  mergeRemote,
  throttle,
  type SyncElement,
} from '../src/whiteboard/whiteboardSync.js';

const el = (id: string, version: number, versionNonce = 100, extra: Partial<SyncElement> = {}): SyncElement => ({
  id,
  version,
  versionNonce,
  isDeleted: false,
  type: 'rectangle',
  ...extra,
});

describe('whiteboard sync helpers', () => {
  afterEach(() => vi.useRealTimers());

  it('uses the same merge rule as the server', () => {
    expect(incomingWins(undefined, el('a', 1))).toBe(true);
    expect(incomingWins(el('a', 2), el('a', 3))).toBe(true);
    expect(incomingWins(el('a', 3), el('a', 2))).toBe(false);
    expect(incomingWins(el('a', 2, 50), el('a', 2, 10))).toBe(true);
    expect(incomingWins(el('a', 2, 10), el('a', 2, 50))).toBe(false);
  });

  it('merges remote elements, appends new ones and keeps the element being edited', () => {
    const local = [el('a', 1, 1, { x: 0 }), el('b', 5, 1, { x: 0 }), el('c', 1, 1, { x: 0 })];
    const remote = [el('a', 2, 1, { x: 9 }), el('b', 3, 1, { x: 9 }), el('c', 4, 1, { x: 9 }), el('d', 1)];
    const merged = mergeRemote(local, remote, 'c');
    expect(merged.map((e) => [e.id, e.x ?? null])).toEqual([
      ['a', 9], // remote newer
      ['b', 0], // local newer
      ['c', 0], // being edited locally
      ['d', null], // new
    ]);
  });

  it('orders by fractional index when every element has one', () => {
    const merged = mergeRemote([el('a', 1, 1, { index: 'a2' })], [el('b', 1, 1, { index: 'a1' })]);
    expect(merged.map((e) => e.id)).toEqual(['b', 'a']);
  });

  it('only reports elements the server has not seen at that version', () => {
    const t = new VersionTracker();
    t.markKnown([el('a', 2), el('b', 1)]);
    const scene = [el('a', 2), el('b', 2), el('c', 1), el('gone', 1, 1, { isDeleted: true })];
    // b was edited, c is new; a is unchanged; a new element deleted before syncing is skipped.
    expect(t.changes(scene).map((e) => e.id)).toEqual(['b', 'c']);
    t.markKnown([el('b', 2), el('c', 1)]);
    expect(t.changes(scene)).toEqual([]);
    // Deleting a known element is a change (a tombstone with a higher version).
    expect(t.changes([el('a', 3, 1, { isDeleted: true })]).map((e) => e.id)).toEqual(['a']);
    t.reset();
    expect(t.changes([el('a', 2)])).toHaveLength(1);
  });

  it('batches by size and count so frames stay under the WebSocket limit', () => {
    const big = { id: 'x', pad: 'z'.repeat(1000) };
    const small = { id: 's' };
    const batches = batchBySize([big, big, small, small, small], 1500, 2);
    expect(batches.map((b) => b.length)).toEqual([1, 2, 2]); // [big] [big, small] [small, small]
    expect(batchBySize([], 100, 10)).toEqual([]);
  });

  it('lists file ids of live images only', () => {
    expect(
      imageFileIds([
        el('i1', 1, 1, { type: 'image', fileId: 'f1' }),
        el('i2', 1, 1, { type: 'image', fileId: 'f1' }),
        el('i3', 1, 1, { type: 'image', fileId: 'f2', isDeleted: true }),
        el('r', 1),
      ]),
    ).toEqual(['f1']);
  });

  it('throttles with a trailing call carrying the latest arguments', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const t = throttle(fn, 100);
    t(1);
    t(2);
    t(3);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenLastCalledWith(1);
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn).toHaveBeenLastCalledWith(3);
    t(4);
    t.flush();
    expect(fn).toHaveBeenLastCalledWith(4);
  });

  it('decodes data URLs into blobs for upload', async () => {
    const blob = dataUrlToBlob('data:image/png;base64,iVBORw0KGgo=');
    expect(blob?.type).toBe('image/png');
    expect(blob?.size).toBe(8);
    expect(dataUrlToBlob('nope')).toBeNull();
  });
});
