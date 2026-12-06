export type UserRole = 'admin' | 'member';

export interface User {
  id: number;
  username: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  role: UserRole;
}

export type ChannelType = 'text' | 'voice';

export interface Channel {
  id: number;
  name: string;
  type: ChannelType;
  createdAt?: string;
}

export interface ChatMessage {
  id: number;
  channelId: number;
  userId: number;
  username: string;
  avatarUrl?: string | null;
  content: string;
  attachmentUrl?: string | null;
  createdAt: number | string;
}

export interface PresenceUser {
  userId: number;
  username: string;
  avatarUrl?: string | null;
  role?: UserRole;
  voiceChannelId?: number | null;
}

export interface PlaylistItem {
  id: string | number;
  url: string;
  title: string;
  addedBy?: string;
}

export interface PlaylistState {
  queue: PlaylistItem[];
  currentIndex: number;
  isPlaying: boolean;
  positionSec: number;
  updatedAtMs: number;
}

export interface LiveKitTokenResponse {
  token: string;
  url?: string;
  /** Subscribe-only token (`user-${id}-viewer`) returned when `includeViewer` is requested. */
  viewerToken?: string;
}

export interface NekoConfig {
  url: string;
  displayName: string;
  avatarUrl?: string | null;
  isAdmin?: boolean;
  /** Per-user Neko credentials; present when the backend could provision the member. */
  login?: { usr: string; pwd: string };
}

export interface MediaSearchResult {
  id: string;
  title: string;
  url: string;
  channel: string;
  durationSec: number | null;
  thumbnail: string | null;
}

export type ClientWsMessage =
  | { type: 'chat:send'; channelId: number; content: string; attachmentUrl?: string }
  | { type: 'voice:join'; channelId: number }
  | { type: 'voice:leave' }
  | { type: 'voice:ring-all'; channelId: number }
  | { type: 'sticker:react'; stickerId: string }
  | { type: 'playlist:add'; url: string; title?: string }
  | { type: 'playlist:remove'; itemId: string | number }
  | { type: 'playlist:clear' }
  | { type: 'playlist:ended'; itemId: string | number }
  | { type: 'playlist:move'; itemId: string | number; toIndex: number }
  | {
      type: 'playlist:control';
      action: 'play' | 'pause' | 'seek' | 'next' | 'prev' | 'select';
      positionSec?: number;
      index?: number;
    };

export type ServerWsMessage =
  | { type: 'hello'; user: User; serverNowMs?: number }
  | { type: 'chat:message'; message?: Record<string, unknown>; [key: string]: unknown }
  | { type: 'presence:state'; users?: unknown[]; onlineUsers?: unknown[] }
  | { type: 'channels:updated'; channels?: unknown[] }
  | { type: 'playlist:state'; state?: Partial<PlaylistState>; serverNowMs?: number; [key: string]: unknown }
  | { type: 'error'; code?: string; message?: string };

export interface StickerInfo {
  id: string;
  animated: boolean;
  hasSound: boolean;
  soundMs: number | null;
}

export interface StickerPack {
  id: string;
  name: string;
  author: string | null;
  userId: number | null;
  username: string | null;
  createdAt: number;
  stickers: StickerInfo[];
}

/** A sticker reaction broadcast by the server to everybody in the sender's voice channel. */
export interface StickerReaction {
  reactionId: string;
  voiceChannelId: number;
  userId: number;
  username: string;
  stickerId: string;
  animated: boolean;
  hasSound: boolean;
  soundMs: number | null;
  sentAtMs: number;
}
