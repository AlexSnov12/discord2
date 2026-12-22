import { useSyncExternalStore } from 'react';

/** Whether the members panel is shown, remembered on this device (shown by default). */
export const MEMBERS_PANEL_STORAGE_KEY = 'discord2.membersPanel';

function load(): boolean {
  try {
    return window.localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY) !== 'hidden';
  } catch {
    return true;
  }
}

let open: boolean | null = null;
const listeners = new Set<() => void>();

export function isMembersPanelOpen(): boolean {
  return (open ??= load());
}

export function setMembersPanelOpen(next: boolean): void {
  open = next;
  try {
    window.localStorage.setItem(MEMBERS_PANEL_STORAGE_KEY, next ? 'shown' : 'hidden');
  } catch {
    // Storage unavailable: the choice lasts until the page reloads.
  }
  for (const l of listeners) l();
}

export function toggleMembersPanel(): void {
  setMembersPanelOpen(!isMembersPanelOpen());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The shared show/hide state: the chat header button and the panel's own buttons agree. */
export function useMembersPanelOpen(): boolean {
  return useSyncExternalStore(subscribe, isMembersPanelOpen, () => true);
}

/** Test helper: forget the cached state so the next read comes from localStorage. */
export function resetMembersPanelForTests(): void {
  open = null;
}
