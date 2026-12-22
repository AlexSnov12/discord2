import { useSyncExternalStore } from 'react';

/**
 * Words that mention everyone in the chat («@all», «@todos»…), set by the admin on the server
 * (`GET/PUT /api/mentions`). They arrive with the WebSocket `hello` and live with
 * `mentions:updated`, so connected clients follow a change without reloading.
 */
export const DEFAULT_MENTION_WORDS: readonly string[] = Object.freeze(['all']);
/** Same limits as the backend (`backend/src/mentions.ts`). */
export const MENTION_WORDS_MAX = 10;
export const MENTION_WORD_MAX_LENGTH = 32;

let words: readonly string[] = DEFAULT_MENTION_WORDS;
const listeners = new Set<() => void>();

/** Accepts the server's list (anything unusable leaves the current one). */
export function setMentionWords(value: unknown): void {
  if (!Array.isArray(value)) return;
  const next = value.filter((w): w is string => typeof w === 'string' && w.length > 0).map((w) => w.toLowerCase());
  if (next.length === 0) return;
  if (next.length === words.length && next.every((w, i) => w === words[i])) return;
  words = Object.freeze(next);
  for (const l of listeners) l();
}

export function getMentionWords(): readonly string[] {
  return words;
}

export function useMentionWords(): readonly string[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getMentionWords,
    getMentionWords,
  );
}

/** Test helper. */
export function resetMentionWordsForTests(): void {
  words = DEFAULT_MENTION_WORDS;
  for (const l of listeners) l();
}
