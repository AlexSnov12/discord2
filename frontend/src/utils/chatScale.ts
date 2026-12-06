import { useCallback, useEffect, useState } from 'react';

/** Chat interface sizes (multiplier applied to text, avatars and thumbnails via `--chat-scale`). */
export const CHAT_SCALES = [
  { label: 'Normal', value: 1 },
  { label: 'Grande', value: 1.25 },
  { label: 'Muy grande', value: 1.5 },
  { label: 'Enorme', value: 1.85 },
] as const;

export const DEFAULT_CHAT_SCALE_INDEX = 1;
export const CHAT_SCALE_STORAGE_KEY = 'discord2.chatScale';

function clampIndex(i: number): number {
  return Math.min(CHAT_SCALES.length - 1, Math.max(0, i));
}

export function loadChatScaleIndex(): number {
  try {
    const raw = window.localStorage.getItem(CHAT_SCALE_STORAGE_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    return Number.isInteger(parsed) ? clampIndex(parsed) : DEFAULT_CHAT_SCALE_INDEX;
  } catch {
    return DEFAULT_CHAT_SCALE_INDEX;
  }
}

/** Persisted chat size level (0..3) with helpers to step it. */
export function useChatScale() {
  const [index, setIndex] = useState(loadChatScaleIndex);

  useEffect(() => {
    try {
      window.localStorage.setItem(CHAT_SCALE_STORAGE_KEY, String(index));
    } catch {
      // Storage unavailable: the size just won't persist.
    }
  }, [index]);

  const step = useCallback((delta: number) => setIndex((i) => clampIndex(i + delta)), []);
  return { index, scale: CHAT_SCALES[index]!, step, canGrow: index < CHAT_SCALES.length - 1, canShrink: index > 0 };
}
