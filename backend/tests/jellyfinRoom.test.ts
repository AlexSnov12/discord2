import { describe, expect, it } from 'vitest';
import { JellyfinRoom, JellyfinRoomError, MAX_JELLYFIN_QUEUE, type JellyfinNowPlaying } from '../src/jellyfinRoom.js';

const title = (n: number, runtimeSec: number | null = 100): JellyfinNowPlaying => ({
  id: String(n).repeat(32).slice(0, 32),
  name: `T${n}`,
  type: 'Movie',
  seriesName: null,
  seasonName: null,
  indexNumber: null,
  parentIndexNumber: null,
  productionYear: null,
  runtimeSec,
  hasImage: false,
});
const ana = { id: 1, username: 'ana', isAdmin: false };
const beto = { id: 2, username: 'beto', isAdmin: false };
const admin = { id: 3, username: 'root', isAdmin: true };

function room() {
  let now = 1_000_000;
  const r = new JellyfinRoom(() => now);
  return { r, advance: (sec: number) => (now += sec * 1000) };
}

describe('JellyfinRoom', () => {
  it('starts a picked title playing from 0 and keeps the clock', () => {
    const { r, advance } = room();
    r.start(title(1), 'ana');
    expect(r.state).toMatchObject({ isPlaying: true, positionSec: 0, startedBy: 'ana' });
    advance(30);
    expect(r.position()).toBe(30);
    r.pause();
    advance(10);
    expect(r.position()).toBe(30);
    r.seek(500);
    expect(r.state.positionSec).toBe(100); // clamped to runtime
  });

  it('queues, reorders, plays an entry and enforces remove permissions', () => {
    const { r } = room();
    r.enqueue([title(1)], ana); // nothing on: starts right away
    expect(r.state.item?.name).toBe('T1');
    r.enqueue([title(2), title(3)], ana);
    r.enqueue([title(4)], beto);
    expect(r.state.queue.map((q) => q.name)).toEqual(['T2', 'T3', 'T4']);
    const [q2, q3, q4] = r.state.queue.map((q) => q.queueId);
    r.move(q4!, 0);
    expect(r.state.queue.map((q) => q.name)).toEqual(['T4', 'T2', 'T3']);
    expect(() => r.remove(q2!, beto)).toThrow(JellyfinRoomError);
    r.remove(q4!, beto);
    r.remove(q2!, admin);
    r.playQueued(q3!, 'beto');
    expect(r.state).toMatchObject({ item: { name: 'T3' }, isPlaying: true, startedBy: 'ana', queue: [] });
  });

  it('advances on the first ended report near the end only', () => {
    const { r, advance } = room();
    r.start(title(1), 'ana');
    r.enqueue([title(2)], beto);
    advance(20);
    expect(r.ended(title(1).id, 'ana')).toBe(false); // too early: stale/odd report
    advance(80);
    expect(r.ended(title(1).id, 'ana')).toBe(true);
    expect(r.state).toMatchObject({ item: { name: 'T2' }, isPlaying: true, positionSec: 0, queue: [] });
    expect(r.ended(title(1).id, 'beto')).toBe(false); // second viewer's report for the old title
    advance(100);
    expect(r.ended(title(2).id, 'beto')).toBe(true); // queue empty: stays paused at the end
    expect(r.state).toMatchObject({ item: { name: 'T2' }, isPlaying: false, positionSec: 100 });
  });

  it('next with an empty queue stops, and the queue has a cap', () => {
    const { r } = room();
    r.start(title(1), 'ana');
    r.next('ana');
    expect(r.state.item).toBeNull();
    r.start(title(1), 'ana');
    const many = Array.from({ length: MAX_JELLYFIN_QUEUE + 5 }, (_, i) => title(i));
    expect(r.enqueue(many, ana)).toBe(MAX_JELLYFIN_QUEUE);
    expect(() => r.enqueue([title(9)], ana)).toThrow(/llena/);
  });

  it('snapshots and restores title, queue and position, paused', () => {
    const { r, advance } = room();
    r.start(title(1), 'ana');
    r.enqueue([title(2), title(3)], beto);
    advance(42);
    const snap = JSON.parse(JSON.stringify(r.snapshot()));
    expect(snap).toMatchObject({ v: 1, positionSec: 42, item: { name: 'T1' } });

    const { r: fresh } = room();
    expect(fresh.restore(snap)).toBe(true);
    expect(fresh.state).toMatchObject({ item: { name: 'T1' }, isPlaying: false, positionSec: 42, startedBy: 'ana' });
    expect(fresh.state.queue.map((q) => q.name)).toEqual(['T2', 'T3']);
    // Owners survive: beto may still remove his entries, ana may not.
    const [q2] = fresh.state.queue.map((q) => q.queueId);
    expect(() => fresh.remove(q2!, ana)).toThrow(JellyfinRoomError);
    fresh.remove(q2!, beto);
    // New entries never reuse a restored queueId.
    fresh.enqueue([title(4)], ana);
    const ids = fresh.state.queue.map((q) => q.queueId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('ignores malformed snapshots', () => {
    const { r } = room();
    expect(r.restore(null)).toBe(false);
    expect(r.restore({ v: 2 })).toBe(false);
    expect(r.restore({ v: 1, item: { id: 5 }, queue: [{ nope: true }], positionSec: 'x' })).toBe(true);
    expect(r.state).toMatchObject({ item: null, queue: [], positionSec: 0, isPlaying: false });
  });
});
