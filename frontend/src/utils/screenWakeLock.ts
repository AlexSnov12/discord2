import { useEffect } from 'react';
import { getDesktopApi } from './nativeBridge.js';

/**
 * Keeps the screen on while a stream or the cinema is on screen (desktop app, Android and browser).
 * Chromium only does it for video with its own audio, and LiveKit's screen shares are muted video
 * (the audio is a separate track), so the monitor or the phone went dark mid-stream.
 *
 * Several tiles can ask at once: a counter keeps one lock while any of them is mounted and active.
 *  - Desktop app (shell 2.12+): `discord2Desktop.setKeepAwake` → Electron `powerSaveBlocker`.
 *  - Elsewhere: the Screen Wake Lock API. The browser drops it when the page is hidden, so it is
 *    taken again when the page comes back.
 */

interface WakeLockSentinelLike {
  released?: boolean;
  release: () => Promise<void>;
}

let holders = 0;
let sentinel: WakeLockSentinelLike | null = null;
let listening = false;

function desktopSetter(): ((on: boolean) => void) | null {
  const api = getDesktopApi();
  return api && typeof api.setKeepAwake === 'function' ? api.setKeepAwake : null;
}

async function acquireBrowserLock(): Promise<void> {
  const wl = (typeof navigator !== 'undefined' ? navigator : undefined) as
    | { wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> } }
    | undefined;
  if (!wl?.wakeLock || holders === 0 || (sentinel && !sentinel.released)) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  try {
    const s = await wl.wakeLock.request('screen');
    if (holders === 0) void s.release().catch(() => undefined);
    else sentinel = s;
  } catch {
    // Not allowed (battery saver, no user activation yet…): the screen just behaves as usual.
  }
}

function onVisibility(): void {
  if (document.visibilityState === 'visible') void acquireBrowserLock();
}

function apply(on: boolean): void {
  const desktop = desktopSetter();
  if (desktop) {
    try {
      desktop(on);
    } catch {
      // older shell
    }
    return;
  }
  if (on) {
    if (!listening && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
      listening = true;
    }
    void acquireBrowserLock();
  } else {
    if (listening) {
      document.removeEventListener('visibilitychange', onVisibility);
      listening = false;
    }
    const s = sentinel;
    sentinel = null;
    if (s && !s.released) void s.release().catch(() => undefined);
  }
}

/** Takes one hold on the screen; returns the function that gives it back (call it once). */
export function holdScreenAwake(): () => void {
  holders += 1;
  if (holders === 1) apply(true);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders = Math.max(0, holders - 1);
    if (holders === 0) apply(false);
  };
}

/** Keeps the screen on while `active` and the component is mounted. */
export function useScreenWakeLock(active: boolean): void {
  useEffect(() => (active ? holdScreenAwake() : undefined), [active]);
}

/** For tests. */
export function screenWakeHolders(): number {
  return holders;
}
