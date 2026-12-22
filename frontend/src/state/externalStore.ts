import { useCallback, useRef, useSyncExternalStore } from 'react';

/**
 * Minimal store outside React state for values that change often (e.g. «escribiendo…»): whoever
 * reads it subscribes with `useExternalStore`, so a change repaints only those readers instead of
 * every component under the hook that owns it.
 */
export interface ReadableStore<T> {
  get(): T;
  subscribe(listener: () => void): () => void;
}

export interface ExternalStore<T> extends ReadableStore<T> {
  /** Replaces the value; an updater that returns the same reference notifies nobody. */
  set(next: T | ((prev: T) => T)): void;
}

export function createExternalStore<T>(initial: T): ExternalStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Reads a slice of the store; the selector must return a stable reference while unchanged. */
export function useExternalStore<T, S>(store: ReadableStore<T>, selector: (value: T) => S): S {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const getSnapshot = useCallback(() => selectorRef.current(store.get()), [store]);
  return useSyncExternalStore(store.subscribe, getSnapshot);
}

/**
 * Keeps the previous reference while `key(value)` is unchanged: a fresh array from the server with
 * the same content (as far as a panel cares) does not repaint that panel.
 */
export function useStableBy<T>(value: T, key: (value: T) => string): T {
  const ref = useRef<{ key: string; value: T } | null>(null);
  const k = key(value);
  if (ref.current === null || ref.current.key !== k) ref.current = { key: k, value };
  return ref.current.value;
}
