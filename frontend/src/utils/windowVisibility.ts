import { useSyncExternalStore } from 'react';
import {
  getDesktopWindowVisibility,
  isWindowsDesktop,
  onDesktopWindowVisibility,
} from './nativeBridge.js';

const listeners = new Set<() => void>();
let desktopVisible: boolean | null = null;
let stop: (() => void) | null = null;

export function getAppWindowVisible(): boolean {
  return desktopVisible ?? (typeof document === 'undefined' || document.visibilityState !== 'hidden');
}

export function subscribeAppWindowVisibility(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    let active = true;
    let receivedEvent = false;
    const notify = () => listeners.forEach((cb) => cb());
    const unsubscribe = onDesktopWindowVisibility((visible) => {
      receivedEvent = true;
      desktopVisible = visible;
      notify();
    });
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', notify);
    // The initial reply can arrive after a newer minimize/restore event.
    void getDesktopWindowVisibility().then((visible) => {
      if (active && !receivedEvent && visible !== null) {
        desktopVisible = visible;
        notify();
      }
    });
    stop = () => {
      active = false;
      unsubscribe();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', notify);
      desktopVisible = null;
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}

export function useAppWindowVisible(): boolean {
  return useSyncExternalStore(subscribeAppWindowVisibility, getAppWindowVisible, () => true);
}

/** UI-only work that Windows can suspend without throttling the entire renderer. */
export function useWindowsUiVisible(): boolean {
  const visible = useAppWindowVisible();
  return !isWindowsDesktop() || visible;
}
