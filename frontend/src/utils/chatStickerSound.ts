import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ChatMessage } from '../types/discord.js';
import { playStickerSound, stickerHasSound } from './stickerSound.js';

/**
 * Times a chat sticker's sound plays when its muted icon is pressed. Stickers carry no repeat
 * count of their own (a sound is just a clip of up to 10 s), so it plays once, the same as when
 * it arrives live. Raise it to replay the clip several times in a row.
 */
export const STICKER_REPLAY_TIMES = 1;
/** A sticker arriving this long after it was sent (a reconnect catching up) stays silent. */
export const LIVE_STICKER_MAX_AGE_MS = 30_000;

const STICKER_URL = /^\/api\/stickers\/([^/?#]+)\/image$/;

/** The sticker id of a chat attachment, or null when the attachment is not a sticker. */
export function stickerIdFromUrl(url: string | null | undefined): string | null {
  return (url && STICKER_URL.exec(url)?.[1]) || null;
}

/** messageId → sounds of its sticker playing now (each message's icon follows its own). */
const playingMessages = new Map<number, number>();
const endPlay = (id: number) => {
  const left = (playingMessages.get(id) ?? 1) - 1;
  if (left > 0) playingMessages.set(id, left);
  else playingMessages.delete(id);
};
/** messageId → how many times its sound has started (restarts the animation each time). */
const starts = new Map<number, number>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Plays the sound of the sticker in a chat message, marking that message as "sounding" until it
 * ends so its icon can show it. Respects the sticker volume and mute of the mixer.
 */
export async function playChatStickerSound(
  message: Pick<ChatMessage, 'id' | 'userId' | 'attachmentUrl'>,
  times = 1,
): Promise<boolean> {
  const stickerId = stickerIdFromUrl(message.attachmentUrl);
  if (!stickerId) return false;
  playingMessages.set(message.id, (playingMessages.get(message.id) ?? 0) + 1);
  notify();
  const started = await playStickerSound(stickerId, {
    times,
    onEnded: () => {
      endPlay(message.id);
      notify();
    },
  });
  if (started) {
    // Only once the audio is really playing, so the animation restarts together with it.
    starts.set(message.id, (starts.get(message.id) ?? 0) + 1);
  } else {
    endPlay(message.id);
  }
  notify();
  return started;
}

/** Whether the sticker of this chat message is sounding right now. */
export function useChatStickerPlaying(messageId: number): boolean {
  return useSyncExternalStore(
    subscribe,
    () => playingMessages.has(messageId),
    () => false,
  );
}

/** How many times this message's sticker sound has started (0: never). */
export function useChatStickerStarts(messageId: number): number {
  return useSyncExternalStore(
    subscribe,
    () => starts.get(messageId) ?? 0,
    () => 0,
  );
}

/** Whether a sticker has a sound (null while asking the server). */
export function useStickerHasSound(stickerId: string | null): boolean | null {
  const [state, setState] = useState<{ id: string | null; hasSound: boolean | null }>({ id: stickerId, hasSound: null });
  useEffect(() => {
    if (!stickerId) return;
    let alive = true;
    void stickerHasSound(stickerId).then((hasSound) => {
      if (alive) setState({ id: stickerId, hasSound });
    });
    return () => {
      alive = false;
    };
  }, [stickerId]);
  return state.id === stickerId ? state.hasSound : null;
}

export interface FeedTail {
  channelId: number;
  lastId: number;
}

/**
 * Sticker messages that just arrived live in the channel being read: newer than the tail seen
 * on the previous render of the same channel, and sent moments ago. Opening a channel (no
 * previous tail, or another channel) yields nothing, so history never sounds.
 */
export function liveStickerMessages(
  previous: FeedTail | null,
  channelId: number,
  messages: readonly ChatMessage[],
  now = Date.now(),
): ChatMessage[] {
  if (!previous || previous.channelId !== channelId) return [];
  return messages.filter((m) => {
    if (m.id <= previous.lastId || !stickerIdFromUrl(m.attachmentUrl)) return false;
    const raw = m.createdAt;
    const sentAt = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    return Number.isFinite(sentAt) && now - sentAt <= LIVE_STICKER_MAX_AGE_MS;
  });
}

/** Test helper. */
export function resetChatStickerSoundForTests(): void {
  playingMessages.clear();
  starts.clear();
  notify();
}
