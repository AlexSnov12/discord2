import { useSyncExternalStore } from 'react';
import { isNarrowScreen, NARROW_QUERY } from './useNarrowScreen.js';

/**
 * Whether the members panel is shown. Two separate states, and the screen width decides which one
 * applies (it is read again on every change, so it follows a resized window):
 * - wide: the preference remembered on this device (shown by default);
 * - narrow (`isNarrowScreen`, a phone): a sheet over the view that starts closed and is never
 *   remembered, so it never overwrites the saved preference.
 */
export const MEMBERS_PANEL_STORAGE_KEY = 'discord2.membersPanel';

function loadSaved(): boolean {
  try {
    return window.localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY) !== 'hidden';
  } catch {
    return true;
  }
}

let saved: boolean | null = null;
let sheetOpen = false;
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

export function isMembersPanelOpen(): boolean {
  if (isNarrowScreen()) return sheetOpen;
  return (saved ??= loadSaved());
}

export function setMembersPanelOpen(next: boolean): void {
  if (isNarrowScreen()) {
    sheetOpen = next;
  } else {
    saved = next;
    try {
      window.localStorage.setItem(MEMBERS_PANEL_STORAGE_KEY, next ? 'shown' : 'hidden');
    } catch {
      // Storage unavailable: the choice lasts until the page reloads.
    }
  }
  notify();
}

export function toggleMembersPanel(): void {
  setMembersPanelOpen(!isMembersPanelOpen());
}

/** Crossing the narrow breakpoint: the sheet closes and the other state applies again. */
let stopWatchingWidth: (() => void) | null = null;
function watchWidth(): void {
  if (stopWatchingWidth || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  const mq = window.matchMedia(NARROW_QUERY);
  const onChange = () => {
    sheetOpen = false;
    notify();
  };
  mq.addEventListener?.('change', onChange);
  stopWatchingWidth = () => mq.removeEventListener?.('change', onChange);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  watchWidth();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopWatchingWidth?.();
      stopWatchingWidth = null;
    }
  };
}

/** The shared show/hide state: the chat header button and the panel's own buttons agree. */
export function useMembersPanelOpen(): boolean {
  return useSyncExternalStore(subscribe, isMembersPanelOpen, () => true);
}

/** Test helper: forget the cached state so the next read comes from localStorage. */
export function resetMembersPanelForTests(): void {
  saved = null;
  sheetOpen = false;
}
