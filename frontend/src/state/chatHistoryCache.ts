import type { ChatMessage } from '../types/discord.js';

export interface ChannelHistory {
  loaded: boolean;
  hasMore: boolean;
  /**
   * Missed live updates (the WebSocket dropped): what is cached is still shown at once, and the
   * latest page is read again on the next visit to reconcile new, edited and deleted messages.
   */
  stale?: boolean;
}

// Keep a compact, contiguous tail of recent conversations. An open history
// being explored can grow temporarily until the reader returns to the end.
export const ACTIVE_HISTORY_LIMIT = 300;
export const INACTIVE_HISTORY_LIMIT = 100;
/** Text channels kept in memory (the most recently visited); the oldest is dropped past it. */
export const CACHED_CHANNEL_LIMIT = 8;

export interface ChatHistoryCache {
  messages: Record<number, ChatMessage[]>;
  pins: Record<number, ChatMessage[]>;
  history: Record<number, ChannelHistory>;
  recent: number[];
}

export function emptyChatHistoryCache(): ChatHistoryCache {
  return { messages: {}, pins: {}, history: {}, recent: [] };
}

/** Return a copy only if a channel was touched or a cache entry was removed/trimmed. */
export function limitChatHistory(
  cache: ChatHistoryCache,
  activeChannel: number | null,
  followingLatest: boolean,
): ChatHistoryCache {
  const recent = activeChannel === null
    ? cache.recent
    : [activeChannel, ...cache.recent.filter((id) => id !== activeChannel)].slice(0, CACHED_CHANNEL_LIMIT);
  const retained = new Set(recent);
  let messages = cache.messages;
  let pins = cache.pins;
  let history = cache.history;
  for (const [key, list] of Object.entries(cache.messages)) {
    const id = Number(key);
    if (!retained.has(id)) {
      if (messages === cache.messages) messages = { ...messages };
      delete messages[id];
      continue;
    }
    const limit = id === activeChannel
      ? (followingLatest ? ACTIVE_HISTORY_LIMIT : Infinity)
      : INACTIVE_HISTORY_LIMIT;
    if (list.length > limit) {
      if (messages === cache.messages) messages = { ...messages };
      messages[id] = list.slice(-limit);
      if (history[id] && !history[id].hasMore) {
        if (history === cache.history) history = { ...history };
        history[id] = { ...history[id], hasMore: true };
      }
    }
  }
  for (const key of Object.keys(cache.pins)) {
    const id = Number(key);
    if (retained.has(id)) continue;
    if (pins === cache.pins) pins = { ...pins };
    delete pins[id];
  }
  for (const key of Object.keys(history)) {
    const id = Number(key);
    if (retained.has(id)) continue;
    if (history === cache.history) history = { ...history };
    delete history[id];
  }
  if (messages === cache.messages && pins === cache.pins && history === cache.history &&
      recent.length === cache.recent.length && recent.every((id, index) => id === cache.recent[index])) return cache;
  return { messages, pins, history, recent };
}

export function forgetChatChannels(cache: ChatHistoryCache, ids: readonly number[]): ChatHistoryCache {
  const messages = { ...cache.messages };
  const pins = { ...cache.pins };
  const history = { ...cache.history };
  for (const id of ids) {
    delete messages[id];
    delete pins[id];
    delete history[id];
  }
  return { messages, pins, history, recent: cache.recent.filter((id) => !ids.includes(id)) };
}
