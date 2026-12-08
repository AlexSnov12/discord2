import { useSyncExternalStore } from 'react';
import { api } from '../api/client.js';
import type { FavoriteSticker } from '../types/discord.js';

/**
 * The current user's favorite stickers, shared by the picker and the chat so a star toggled in
 * either place shows up everywhere. The server is the source of truth; toggles are optimistic.
 */
interface FavState {
  ids: string[];
  infos: Map<string, FavoriteSticker>;
  loaded: boolean;
}

let state: FavState = { ids: [], infos: new Map(), loaded: false };
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

const set = (next: FavState) => {
  state = next;
  listeners.forEach((l) => l());
};

/** Fetches the favorites from the server (deduplicated). */
export function refreshStickerFavorites(): Promise<void> {
  if (loading) return loading;
  loading = api
    .listStickerFavorites()
    .then(({ ids, stickers }) => set({ ids, infos: new Map(stickers.map((s) => [s.id, s])), loaded: true }))
    .catch(() => set({ ...state, loaded: true }))
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Adds or removes a favorite; rolls back and rethrows when the server refuses. */
export async function setStickerFavorite(id: string, value: boolean): Promise<void> {
  const before = state;
  set({
    ...state,
    ids: value ? (state.ids.includes(id) ? state.ids : [...state.ids, id]) : state.ids.filter((x) => x !== id),
  });
  try {
    await api.setStickerFavorite(id, value);
  } catch (err) {
    set(before);
    throw err;
  }
  if (value && !state.infos.has(id)) void refreshStickerFavorites();
}

/** Current favorite ids (outside React). */
export function getStickerFavoriteIds(): string[] {
  return state.ids;
}

/** Test helper: forget everything between tests. */
export function resetStickerFavorites(): void {
  loading = null;
  set({ ids: [], infos: new Map(), loaded: false });
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useStickerFavorites(): FavState {
  return useSyncExternalStore(subscribe, () => state);
}
