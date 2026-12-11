import { useSyncExternalStore } from 'react';

/**
 * Size of the sticker grid, shared by every picker (chat, call bar, playlist…) and remembered
 * between sessions. In the popover it is the number of stickers per row (5, 2 or 1); in the
 * horizontal call bar it is the number of rows (3, 2 or 1), so the bar keeps its height.
 */
export type StickerGridSize = 'normal' | 'medium' | 'large';

export const STICKER_GRID_SIZES: ReadonlyArray<{ value: StickerGridSize; label: string }> = [
  { value: 'normal', label: 'Pequeños' },
  { value: 'medium', label: 'Medianos (2 por fila)' },
  { value: 'large', label: 'Grandes (1 por fila)' },
];

export const STICKER_GRID_STORAGE_KEY = 'discord2.stickerGrid';

const isSize = (v: unknown): v is StickerGridSize => v === 'normal' || v === 'medium' || v === 'large';

function read(): StickerGridSize {
  try {
    const raw = window.localStorage.getItem(STICKER_GRID_STORAGE_KEY);
    return isSize(raw) ? raw : 'normal';
  } catch {
    return 'normal';
  }
}

let current: StickerGridSize | null = null;
const listeners = new Set<() => void>();

export function getStickerGridSize(): StickerGridSize {
  if (current === null) current = read();
  return current;
}

export function setStickerGridSize(size: StickerGridSize): void {
  current = size;
  try {
    window.localStorage.setItem(STICKER_GRID_STORAGE_KEY, size);
  } catch {
    // Storage unavailable: the choice just won't persist.
  }
  listeners.forEach((l) => l());
}

/** Test helper: forget the in-memory value so the next read comes from storage. */
export function resetStickerGridSize(): void {
  current = null;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useStickerGridSize(): StickerGridSize {
  return useSyncExternalStore(subscribe, getStickerGridSize, () => 'normal');
}
