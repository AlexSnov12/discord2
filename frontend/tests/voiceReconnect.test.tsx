import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisconnectReason } from 'livekit-client';
import {
  MAX_RECONNECT_ATTEMPTS,
  reconnectDelayMs,
  shouldAutoReconnect,
  useVoiceReconnect,
} from '../src/utils/useVoiceReconnect.js';

describe('voice auto-reconnect rules', () => {
  it('waits 1, 2, 4… s up to 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(reconnectDelayMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('never fights a hang-up, a second device or a kick', () => {
    for (const r of [
      DisconnectReason.CLIENT_INITIATED,
      DisconnectReason.DUPLICATE_IDENTITY,
      DisconnectReason.PARTICIPANT_REMOVED,
      DisconnectReason.ROOM_DELETED,
    ]) {
      expect(shouldAutoReconnect(r)).toBe(false);
    }
    for (const r of [undefined, DisconnectReason.SIGNAL_CLOSE, DisconnectReason.SERVER_SHUTDOWN, DisconnectReason.JOIN_FAILURE]) {
      expect(shouldAutoReconnect(r)).toBe(true);
    }
  });
});

describe('useVoiceReconnect', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
  });

  it('starts a new session after the backoff and resets once connected', () => {
    const { result } = renderHook(() => useVoiceReconnect());
    expect(result.current.session).toBe(0);
    act(() => result.current.dropped());
    expect(result.current.retrying).toBe(true);
    act(() => vi.advanceTimersByTime(999));
    expect(result.current.session).toBe(0);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.session).toBe(1);
    // The retry failed: the next wait is longer.
    act(() => result.current.dropped());
    act(() => vi.advanceTimersByTime(1999));
    expect(result.current.session).toBe(1);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.session).toBe(2);
    act(() => result.current.connected());
    expect(result.current.retrying).toBe(false);
  });

  it('retries at once when the network comes back', () => {
    const { result } = renderHook(() => useVoiceReconnect());
    act(() => result.current.dropped());
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(result.current.session).toBe(1);
  });

  it('gives up after the last attempt, and «Reintentar» starts again', () => {
    const { result } = renderHook(() => useVoiceReconnect());
    for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
      act(() => result.current.dropped());
      act(() => vi.advanceTimersByTime(30_000));
    }
    act(() => result.current.dropped());
    expect(result.current.gaveUp).toBe(true);
    const before = result.current.session;
    act(() => result.current.retryNow());
    expect(result.current.gaveUp).toBe(false);
    expect(result.current.session).toBe(before + 1);
  });

  it('desktop sleep leaves the call and waking rejoins', () => {
    let emit: (p: unknown) => void = () => undefined;
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      onPower: (cb: (p: unknown) => void) => {
        emit = cb;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useVoiceReconnect());
    act(() => emit({ state: 'suspend' }));
    expect(result.current.suspended).toBe(true);
    act(() => emit({ state: 'resume' }));
    expect(result.current.suspended).toBe(false);
    expect(result.current.session).toBe(1);
    expect(result.current.retrying).toBe(true);
    // Waking with a session that never dropped does nothing.
    act(() => result.current.connected());
    act(() => emit({ state: 'resume' }));
    expect(result.current.session).toBe(1);
  });
});
