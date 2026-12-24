import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLL_MS, SHOW_MS, createMutedSpeechDetector, useMutedSpeechWarning } from '../src/utils/mutedSpeech.js';

describe('talking with the microphone muted', () => {
  it('a single click is not speech; 300 ms of voice is', () => {
    const d = createMutedSpeechDetector();
    expect([0.5, 0, 0, 0, 0].map(d).some(Boolean)).toBe(false);
    const d2 = createMutedSpeechDetector();
    expect([0.2, 0.3, 0.02, 0.25].map(d2)).toEqual([false, false, false, true]);
  });

  describe('hook', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('warns while you talk, hides after a while and releases the reader', async () => {
      let level = 0.3;
      const dispose = vi.fn();
      const { result, rerender } = renderHook(({ active, others }) => useMutedSpeechWarning(active, () => ({ read: () => level, dispose }), others), {
        initialProps: { active: true, others: false },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS * 4);
      });
      expect(result.current).toBe(true);
      level = 0;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SHOW_MS + POLL_MS * 2);
      });
      expect(result.current).toBe(false);
      // Others talking (heard through the speakers) never trigger it.
      level = 0.3;
      rerender({ active: true, others: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS * 6);
      });
      expect(result.current).toBe(false);
      rerender({ active: false, others: false });
      expect(dispose).toHaveBeenCalled();
    });
  });
});
