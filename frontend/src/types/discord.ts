import type { JellyfinWsMessage } from './jellyfin.js';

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
  /** Adult-content text channel: its content needs a one-time confirmation per user. */
  nsfw?: boolean;
}

export interface ChatReaction {
  /** Emoji character, or `sticker:<id>`. */
  key: string;
  emoji?: string;
  stickerId?: string;
  users: Array<{ id: number; username: string }>;
}

export interface ChatReplyPreview {
  id: number;
  userId: number;
  username: string;
  content: string;
  hasAttachment: boolean;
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
  editedAt?: number | null;
  pinnedAt?: number | null;
  /** Quoted message id; `reply` is null when that original no longer exists. */
  replyToId?: number | null;
  reply?: ChatReplyPreview | null;
  reactions?: ChatReaction[];
}

export interface ChannelReadState {
  channelId: number;
  /** Last message this user has read in the channel. */
  lastReadId: number;
  /** Messages from others after it (capped by the server at 100). */
  unread: number;
}

/** Someone writing in a text channel right now ("X está escribiendo…"). */
export interface TypingUser {
  userId: number;
  username: string;
}

export interface PresenceUser {
  userId: number;
  username: string;
  avatarUrl?: string | null;
  role?: UserRole;
  voiceChannelId?: number | null;
  /** Unido a la reproducción de la playlist ahora mismo (en alguna de sus pestañas). */
  playlistListening?: boolean;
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
  enabled?: boolean;
  url: string;
  displayName: string;
  avatarUrl?: string | null;
  isAdmin?: boolean;
  /**
   * One-time Neko auto-login (the password changes on every request and expires after
   * `expiresInSec`); present when the backend could provision the member.
   */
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

export type TrackStatus = 'ok' | 'doubtful' | 'pending' | 'unresolved' | 'manual' | 'added';

export interface PlaylistTrack {
  /** Presente en listas guardadas. */
  id?: number;
  status?: TrackStatus;
  /** Artista/título originales (listas de Spotify o pegadas). */
  sourceArtist?: string | null;
  sourceTitle?: string | null;
  /** Vacío mientras la pista no está resuelta en YouTube. */
  url: string;
  title: string;
  channel: string | null;
  durationSec: number | null;
  thumbnail: string | null;
}

/** Preview of an imported (YouTube) playlist. */
export interface PlaylistPreview {
  source: 'youtube';
  sourceUrl: string;
  title: string;
  channel: string | null;
  tracks: PlaylistTrack[];
}

export interface SavedPlaylistSummary {
  id: number;
  name: string;
  source: 'youtube' | 'spotify' | 'paste';
  sourceUrl: string;
  /** Pistas aún sin buscar en YouTube y pistas dudosas o sin resultado. */
  pendingCount?: number;
  doubtfulCount?: number;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  trackCount: number;
  totalDurationSec: number;
  thumbnail: string | null;
  canDelete: boolean;
}

export interface SavedPlaylistDetail extends SavedPlaylistSummary {
  tracks: PlaylistTrack[];
}

export interface SpotifyPreview {
  source: 'spotify';
  sourceUrl: string;
  title: string;
  tracks: Array<{ artist: string; title: string; durationSec: number | null }>;
}

export type ClientWsMessage =
  | { type: 'chat:send'; channelId: number; content: string; attachmentUrl?: string; replyTo?: number; clientId?: string }
  | { type: 'chat:edit'; messageId: number; content: string }
  | { type: 'chat:react'; messageId: number; emoji?: string; stickerId?: string }
  | { type: 'chat:pin'; messageId: number; pinned: boolean }
  | { type: 'chat:delete'; messageId: number }
  | { type: 'chat:typing'; channelId: number }
  | { type: 'voice:join'; channelId: number }
  | { type: 'voice:leave' }
  | { type: 'voice:ring-all'; channelId: number }
  | { type: 'client:visibility'; visible: boolean }
  | { type: 'sticker:react'; stickerId: string; streamId?: string }
  | { type: 'playlist:add'; url: string; title?: string }
  | { type: 'playlist:addMany'; items: Array<{ url: string; title?: string }>; play?: boolean }
  | { type: 'playlist:remove'; itemId: string | number }
  | { type: 'playlist:clear' }
  | { type: 'playlist:shuffle' }
  | { type: 'playlist:ended'; itemId: string | number }
  | { type: 'playlist:listening'; listening: boolean }
  | { type: 'playlist:move'; itemId: string | number; toIndex: number }
  | JellyfinWsMessage
  | {
      type: 'playlist:control';
      action: 'play' | 'pause' | 'seek' | 'next' | 'prev' | 'select';
      positionSec?: number;
      index?: number;
    };

export type ServerWsMessage =
  | { type: 'hello'; user: User; serverNowMs?: number; brand?: unknown; nekoEnabled?: boolean }
  | { type: 'chat:message'; message?: Record<string, unknown>; [key: string]: unknown }
  | { type: 'chat:deleted'; channelId: number; messageId: number }
  /** Something new in a NSFW channel this user has not accepted yet (no content, only for the unread badge). */
  | { type: 'chat:activity'; channelId: number; messageId: number; userId: number }
  | { type: 'chat:typing'; channelId: number; userId: number; username: string }
  | { type: 'presence:state'; users?: unknown[]; onlineUsers?: unknown[] }
  | { type: 'channels:updated'; channels?: unknown[] }
  | { type: 'brand:updated'; brand?: unknown }
  | { type: 'playlist:state'; state?: Partial<PlaylistState>; serverNowMs?: number; [key: string]: unknown }
  | { type: 'error'; code?: string; message?: string };

export interface StickerInfo {
  id: string;
  /** Only personal stickers have a name. */
  name?: string | null;
  animated: boolean;
  hasSound: boolean;
  soundMs: number | null;
}

/** A favorite as returned by the server (it may belong to somebody else's personal pack). */
export interface FavoriteSticker extends StickerInfo {
  packName: string;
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

/** A pack made in the Stickers activity: it groups existing stickers (anyone's). */
export interface StickerCollection {
  id: string;
  name: string;
  userId: number | null;
  username: string | null;
  /** The chosen cover, else the first sticker; null when empty. */
  coverId: string | null;
  createdAt: number;
  /** Whether it is in the current user's sticker bar. */
  inBar: boolean;
  stickers: StickerInfo[];
}

/** A video stretch converted by the server: animated WebP and its Ogg/Opus sound, in base64. */
export interface VideoStickerClip {
  image: string;
  sound: string | null;
  durationMs: number;
  width: number;
  height: number;
}

/** One author's stickers in the public gallery. */
export interface StickerGalleryAuthor {
  userId: number;
  username: string;
  stickers: StickerInfo[];
}

/** A sticker reaction broadcast by the server to everybody in the sender's voice channel. */
export interface StickerReaction {
  reactionId: string;
  voiceChannelId: number;
  userId: number;
  username: string;
  stickerId: string;
  streamId?: string | null;
  animated: boolean;
  hasSound: boolean;
  soundMs: number | null;
  sentAtMs: number;
}
