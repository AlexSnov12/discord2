import { describe, expect, it } from 'vitest';
import { planCinemaSync, SEEK_COOLDOWN_MS } from '../src/utils/cinemaSync.js';

const base = { actualSec: 100, expectedSec: 100, buffering: false, sinceLastSeekMs: 60_000, force: false };

describe('planCinemaSync', () => {
  it('leaves an aligned player alone', () => {
    expect(planCinemaSync({ ...base, expectedSec: 100.3 })).toEqual({ seekTo: null, rate: 1 });
  });

  it('absorbs small drifts with the playback rate instead of seeking', () => {
    const behind = planCinemaSync({ ...base, expectedSec: 103 });
    expect(behind.seekTo).toBeNull();
    expect(behind.rate).toBeGreaterThan(1);
    expect(behind.rate).toBeLessThanOrEqual(1.08);
    const ahead = planCinemaSync({ ...base, expectedSec: 98 });
    expect(ahead.seekTo).toBeNull();
    expect(ahead.rate).toBeLessThan(1);
  });

  it('never corrects while the player is buffering (that caused the stutter loop)', () => {
    expect(planCinemaSync({ ...base, expectedSec: 140, buffering: true })).toEqual({ seekTo: null, rate: 1 });
  });

  it('hard-seeks big drifts, but not twice within the cooldown', () => {
    expect(planCinemaSync({ ...base, expectedSec: 120 }).seekTo).toBe(120);
    expect(planCinemaSync({ ...base, expectedSec: 120, sinceLastSeekMs: SEEK_COOLDOWN_MS - 1 }).seekTo).toBeNull();
  });

  it('follows explicit changes at once unless already close', () => {
    expect(planCinemaSync({ ...base, expectedSec: 300, buffering: true, force: true }).seekTo).toBe(300);
    expect(planCinemaSync({ ...base, expectedSec: 100.5, force: true }).seekTo).toBeNull();
  });
});
