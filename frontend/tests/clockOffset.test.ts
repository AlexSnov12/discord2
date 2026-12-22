import { describe, it, expect } from 'vitest';
import {
  CLOCK_SAMPLE_WINDOW_MS,
  ClockOffsetEstimator,
  nextPublishedOffset,
} from '../src/utils/clockOffset.js';

describe('ClockOffsetEstimator', () => {
  it('keeps the least delayed sample: a late message does not move the estimate', () => {
    const clock = new ClockOffsetEstimator();
    expect(clock.add(1000, 0)).toBe(1000);
    // This one waited 300 ms more on the network.
    expect(clock.add(700, 1000)).toBe(1000);
    expect(clock.add(990, 2000)).toBe(1000);
  });

  it('forgets old samples, so a slower but real change is followed', () => {
    const clock = new ClockOffsetEstimator();
    clock.add(1000, 0);
    expect(clock.add(900, CLOCK_SAMPLE_WINDOW_MS + 1)).toBe(900);
  });

  it('follows a jump of the local clock after a few samples, not after one', () => {
    const clock = new ClockOffsetEstimator();
    clock.add(1000, 0);
    expect(clock.add(-4000, 1000)).toBe(1000);
    expect(clock.add(-4000, 2000)).toBe(1000);
    expect(clock.add(-4000, 3000)).toBe(-4000);
  });
});

describe('nextPublishedOffset', () => {
  it('ignores tiny changes and takes real ones', () => {
    expect(nextPublishedOffset(1000, 1030)).toBe(1000);
    expect(nextPublishedOffset(1000, 1200)).toBe(1200);
    expect(nextPublishedOffset(0, -500)).toBe(-500);
  });
});
