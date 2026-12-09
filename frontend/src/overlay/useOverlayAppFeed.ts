import { useEffect } from 'react';
import type { PlaylistState, StickerReaction } from '../types/discord.js';
import { emitOverlayEvent, publishOverlayTopic } from './feed.js';
import {
  EVENT_REACTION,
  TOPIC_PLAYLIST,
  type OverlayPlaylistTopic,
  type OverlayReactionEvent,
  type OverlayTrack,
} from './topics.js';

function track(item: PlaylistState['queue'][number] | undefined): OverlayTrack | null {
  if (!item) return null;
  const t: OverlayTrack = { id: String(item.id), title: item.title };
  if (item.addedBy) t.addedBy = item.addedBy;
  return t;
}

export function playlistTopic(playlist: PlaylistState): OverlayPlaylistTopic {
  const i = playlist.currentIndex;
  return {
    current: track(playlist.queue[i]),
    next: track(playlist.queue[i + 1]),
    isPlaying: playlist.isPlaying,
  };
}

/**
 * True for a sticker aimed at one of *my* screen shares: stream ids are `<identity>:<source>`
 * and my LiveKit identity is `user-<id>` (the `-viewer` suffix is already stripped).
 */
export function isReactionToMyStream(reaction: StickerReaction, userId: number): boolean {
  return typeof reaction.streamId === 'string' && reaction.streamId.startsWith(`user-${userId}:`);
}

/** Feeds the overlay from App-level state (playlist and sticker reactions). */
export function useOverlayAppFeed({
  userId,
  playlist,
  subscribeStickerReactions,
}: {
  userId: number | null;
  playlist: PlaylistState;
  subscribeStickerReactions: (listener: (reaction: StickerReaction) => void) => () => void;
}): void {
  const topic = playlistTopic(playlist);
  const key = JSON.stringify(topic);
  useEffect(() => {
    publishOverlayTopic(TOPIC_PLAYLIST, userId === null ? null : (JSON.parse(key) as OverlayPlaylistTopic));
  }, [key, userId]);

  useEffect(() => {
    if (userId === null) return;
    return subscribeStickerReactions((r) => {
      if (!isReactionToMyStream(r, userId)) return;
      const event: OverlayReactionEvent = { reactionId: r.reactionId, stickerId: r.stickerId, username: r.username };
      emitOverlayEvent(EVENT_REACTION, event);
    });
  }, [userId, subscribeStickerReactions]);
}
