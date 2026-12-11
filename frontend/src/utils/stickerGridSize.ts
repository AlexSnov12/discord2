import { useSyncExternalStore } from 'react';

/**
 * Size of the sticker grid, remembered between sessions and kept apart for each presentation:
 * the small popover of the chat and the big horizontal bar (calls, reactions) each have their
 * own choice. In the popover it is the number of stickers per row (5, 2 or 1); in the bar it is
 * the number of rows (3, 2 or 1), so the bar keeps its height.
 */
export type StickerGridSize = 'normal' | 'medium' | 'large';

/** Presentation of the picker; matches `StickerPicker`'s `layout` prop. */
export type StickerGridLayout = 'popover' | 'bar';

export const STICKER_GRID_SIZES: ReadonlyArray<{ value: StickerGridSize; label: string }> = [
  { value: 'normal', label: 'Pequeños' },
  { value: 'medium', label: 'Medianos (2 por fila)' },
  { value: 'large', label: 'Grandes (1 por fila)' },
];

/** Old key shared by every picker; still read once as the starting value of both. */
export const STICKER_GRID_STORAGE_KEY = 'discord2.stickerGrid';

export function stickerGridStorageKey(layout: StickerGridLayout): string {
  return `${STICKER_GRID_STORAGE_KEY}.${layout}`;
}

const isSize = (v: unknown): v is StickerGridSize => v === 'normal' || v === 'medium' || v === 'large';

function read(layout: StickerGridLayout): StickerGridSize {
  try {
    const own = window.localStorage.getItem(stickerGridStorageKey(layout));
    if (isSize(own)) return own;
    // Migration: before the split there was a single value for both presentations.
    const legacy = window.localStorage.getItem(STICKER_GRID_STORAGE_KEY);
    return isSize(legacy) ? legacy : 'normal';
  } catch {
    return 'normal';
  }
}

const current: Record<StickerGridLayout, StickerGridSize | null> = { popover: null, bar: null };
const listeners = new Set<() => void>();

export function getStickerGridSize(layout: StickerGridLayout = 'popover'): StickerGridSize {
  return (current[layout] ??= read(layout));
}

export function setStickerGridSize(layout: StickerGridLayout, size: StickerGridSize): void {
  current[layout] = size;
  try {
    window.localStorage.setItem(stickerGridStorageKey(layout), size);
  } catch {
    // Storage unavailable: the choice just won't persist.
  }
  listeners.forEach((l) => l());
}

/** Test helper: forget the in-memory values so the next read comes from storage. */
export function resetStickerGridSize(): void {
  current.popover = null;
  current.bar = null;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useStickerGridSize(layout: StickerGridLayout = 'popover'): StickerGridSize {
  return useSyncExternalStore(subscribe, () => getStickerGridSize(layout), () => 'normal');
}
