/** Feed topics produced by the main window (docs/overlay.md). Keep them small and serializable. */

export const TOPIC_VOICE = 'voice';
export const TOPIC_PLAYLIST = 'playlist';
export const EVENT_REACTION = 'reaction';

export interface OverlayVoiceParticipant {
  identity: string;
  name: string;
  avatarUrl?: string;
  isLocal: boolean;
  speaking: boolean;
  micMuted: boolean;
  deafened: boolean;
  sharing: boolean;
}

/** `null` when not in a call. */
export interface OverlayVoiceTopic {
  channelName: string;
  participants: OverlayVoiceParticipant[];
}

export interface OverlayTrack {
  id: string;
  title: string;
  addedBy?: string;
}

export interface OverlayPlaylistTopic {
  current: OverlayTrack | null;
  next: OverlayTrack | null;
  isPlaying: boolean;
}

/** A sticker someone sent to *your* screen share. */
export interface OverlayReactionEvent {
  reactionId: string;
  stickerId: string;
  username: string;
}
