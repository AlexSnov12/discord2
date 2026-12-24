import { useCallback, useEffect, useRef, useState } from 'react';
import { DisconnectReason } from 'livekit-client';
import { onDesktopPower } from './desktopShell.js';

/**
 * Coming back to the call on its own after an unexpected drop (A2): sleeping laptop, wifi ↔ mobile
 * data, the Servidor, gluetun or LiveKit restarting. VoiceStage rebuilds its whole session (new
 * token, new room / native join) every time `session` changes, so a retry can never leave two
 * sessions alive: the previous one is torn down first by the effect cleanup.
 *
 *  - Waits 1, 2, 4… up to 30 s between attempts, and gives up after `MAX_ATTEMPTS` (the UI then
 *    offers «Reintentar»).
 *  - Retries at once when the network comes back (`online`), when the page becomes visible again
 *    and when the desktop wakes up.
 *  - Desktop going to sleep: leaves the call cleanly (`suspended`), so the others do not see a ghost
 *    for the 20 s of LiveKit's departure timeout, and rejoins on waking.
 */

export const MAX_RECONNECT_ATTEMPTS = 10;
const MAX_DELAY_MS = 30_000;

/** Wait before attempt `attempt` (0-based): 1, 2, 4, 8, 16, 30, 30… s. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(MAX_DELAY_MS, 1000 * 2 ** Math.max(0, attempt));
}

/**
 * Whether a browser-room drop should be retried. Not when we hung up, someone else took the
 * identity (same account joined from another device: retrying would kick them back and forth), we
 * were removed, or the room is gone.
 */
export function shouldAutoReconnect(reason: DisconnectReason | undefined): boolean {
  switch (reason) {
    case DisconnectReason.CLIENT_INITIATED:
    case DisconnectReason.DUPLICATE_IDENTITY:
    case DisconnectReason.PARTICIPANT_REMOVED:
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED:
    case DisconnectReason.USER_REJECTED:
    case DisconnectReason.USER_UNAVAILABLE:
      return false;
    default:
      return true;
  }
}

export interface VoiceReconnect {
  /** Bumped for every new attempt: the connection effect depends on it. */
  session: number;
  /** Retrying (waiting or connecting) after a drop. */
  retrying: boolean;
  /** Gave up after `MAX_RECONNECT_ATTEMPTS`; `retryNow` starts again. */
  gaveUp: boolean;
  /** Desktop asleep: the call was left on purpose and comes back on waking. */
  suspended: boolean;
  /** The current attempt connected: back to normal. */
  connected: () => void;
  /** Unexpected drop (or a retry that failed): schedule the next attempt. */
  dropped: () => void;
  /** Try again now (button, network back, wake-up). */
  retryNow: () => void;
}

export function useVoiceReconnect(): VoiceReconnect {
  const [session, setSession] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const attemptRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef(false);
  const suspendedRef = useRef(false);
  suspendedRef.current = suspended;

  const clearTimer = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const retryNow = useCallback(() => {
    clearTimer();
    pendingRef.current = false;
    setGaveUp(false);
    setRetrying(true);
    setSession((s) => s + 1);
  }, []);

  const dropped = useCallback(() => {
    if (pendingRef.current) return;
    clearTimer();
    const attempt = attemptRef.current;
    if (attempt >= MAX_RECONNECT_ATTEMPTS) {
      setRetrying(false);
      setGaveUp(true);
      return;
    }
    attemptRef.current = attempt + 1;
    pendingRef.current = true;
    setRetrying(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      pendingRef.current = false;
      setSession((s) => s + 1);
    }, reconnectDelayMs(attempt));
  }, []);

  const connected = useCallback(() => {
    attemptRef.current = 0;
    setRetrying(false);
    setGaveUp(false);
  }, []);

  // Something changed for the better: do not wait for the timer.
  const stateRef = useRef({ retrying, gaveUp });
  stateRef.current = { retrying, gaveUp };
  useEffect(() => {
    const kick = () => {
      const { retrying: r, gaveUp: g } = stateRef.current;
      if (!r && !g) return;
      attemptRef.current = 0;
      retryNow();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') kick();
    };
    window.addEventListener('online', kick);
    document.addEventListener('visibilitychange', onVisible);
    const offPower = onDesktopPower((state) => {
      if (state === 'suspend') {
        clearTimer();
        pendingRef.current = false;
        setSuspended(true);
      } else if (suspendedRef.current || stateRef.current.retrying || stateRef.current.gaveUp) {
        // Only when the call was left (or lost) around the sleep: a session that survived stays.
        attemptRef.current = 0;
        setSuspended(false);
        retryNow();
      }
    });
    return () => {
      window.removeEventListener('online', kick);
      document.removeEventListener('visibilitychange', onVisible);
      offPower();
      clearTimer();
    };
  }, [retryNow]);

  return { session, retrying, gaveUp, suspended, connected, dropped, retryNow };
}
