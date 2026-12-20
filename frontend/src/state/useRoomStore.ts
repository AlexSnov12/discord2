import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  buildWebSocketUrl,
  normalizeChannel,
  normalizeMessage,
} from '../api/client.js';
import type {
  Channel,
  ChannelType,
  ChatMessage,
  ClientWsMessage,
  TypingUser,
  PlaylistItem,
  PlaylistState,
  PresenceUser,
  User,
  StickerReaction,
} from '../types/discord.js';
import { chunkPlaylistItems } from '../utils/playlistBatch.js';
import { INITIAL_JELLYFIN, normalizeJellyfinState, type JellyfinState, type JellyfinWsMessage } from '../types/jellyfin.js';
import { feedback } from '../utils/feedback.js';
import { setBrand } from '../utils/brand.js';
import { clearChatDrafts, newClientId } from './chatDrafts.js';

export type ActiveView = 'chat' | 'voice' | 'playlist' | 'neko' | 'whiteboard' | 'jellyfin';

/** Raw `whiteboard:*` server message (and errors answering one), handled by the Pizarrón panel. */
export type WhiteboardWsMessage = Record<string, unknown> & { type: string };
export type WsStatus = 'disconnected' | 'connecting' | 'connected' | 'unauthorized';

export interface IncomingRing {
  ringId: number;
  channelId: number;
  channelName: string;
  fromUsername: string;
  audioUrl: string;
}

const INITIAL_PLAYLIST: PlaylistState = {
  queue: [],
  currentIndex: -1,
  isPlaying: false,
  positionSec: 0,
  updatedAtMs: Date.now(),
};

function normalizePresenceList(rawList: unknown[]): PresenceUser[] {
  return rawList
    .map((item): PresenceUser | null => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const userId = Number(obj.userId ?? obj.user_id ?? obj.id ?? 0);
      const username = String(obj.username ?? '');
      if (!username) return null;
      const presence: PresenceUser = {
        userId,
        username,
        voiceChannelId:
          obj.voiceChannelId !== undefined
            ? (obj.voiceChannelId as number | null)
            : obj.voice_channel_id !== undefined
              ? (obj.voice_channel_id as number | null)
              : null,
      };
      if (typeof obj.avatarUrl === 'string' && obj.avatarUrl) {
        presence.avatarUrl = obj.avatarUrl;
      }
      if (obj.role === 'admin' || obj.role === 'member') {
        presence.role = obj.role;
      }
      return presence;
    })
    .filter((u): u is PresenceUser => u !== null);
}

function normalizePlaylistState(raw: Record<string, unknown>): PlaylistState {
  const source =
    raw.state && typeof raw.state === 'object' ? (raw.state as Record<string, unknown>) : raw;
  const rawQueue = Array.isArray(source.queue) ? source.queue : [];
  const queue: PlaylistItem[] = rawQueue
    .map((entry, idx): PlaylistItem | null => {
      if (!entry || typeof entry !== 'object') return null;
      const item = entry as Record<string, unknown>;
      const url = String(item.url ?? '');
      if (!url) return null;
      const normalized: PlaylistItem = {
        id: (item.id as string | number | undefined) ?? `${idx}-${url}`,
        url,
        title: String(item.title ?? url),
      };
      const addedBy =
        typeof item.addedBy === 'string'
          ? item.addedBy
          : typeof item.added_by === 'string'
            ? item.added_by
            : undefined;
      if (addedBy !== undefined) {
        normalized.addedBy = addedBy;
      }
      return normalized;
    })
    .filter((i): i is PlaylistItem => i !== null);

  return {
    queue,
    currentIndex: Number(source.currentIndex ?? 0),
    isPlaying: Boolean(source.isPlaying),
    positionSec: Number(source.positionSec ?? 0),
    updatedAtMs: Number(source.updatedAtMs ?? Date.now()),
  };
}

/** Default cooldown assumed locally after reacting; the server's COOLDOWN error corrects it. */
export const STICKER_COOLDOWN_MS = 5000;

export function normalizeStickerReaction(raw: Record<string, unknown>): StickerReaction | null {
  if (typeof raw.stickerId !== 'string' || typeof raw.reactionId !== 'string') return null;
  const streamId =
    typeof raw.streamId === 'string' && /^[\w:.-]{1,100}$/.test(raw.streamId)
      ? raw.streamId
      : null;
  return {
    reactionId: raw.reactionId,
    voiceChannelId: Number(raw.voiceChannelId ?? 0),
    userId: Number(raw.userId ?? 0),
    username: String(raw.username ?? ''),
    stickerId: raw.stickerId,
    streamId,
    animated: raw.animated === true,
    hasSound: raw.hasSound === true,
    soundMs: typeof raw.soundMs === 'number' ? raw.soundMs : null,
    sentAtMs: Number(raw.sentAtMs ?? Date.now()),
  };
}

/** How long a chat send waits for the server's confirmation before it counts as failed. */
export const CHAT_ACK_TIMEOUT_MS = 10_000;

/** WebSocket close codes that mean the session is no longer valid (expired, revoked, logged out). */
const SESSION_CLOSE_CODES = new Set([4001, 4002]);

interface PendingSend {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: number;
}

/**
 * Merges a freshly fetched history page into the cached list: the server copy wins inside the
 * page's id range (edits, reactions, deletions made while offline), older cached messages
 * (beyond the page) are kept, and newer ones that arrived live meanwhile are not lost.
 */
export function mergeHistory(cached: ChatMessage[] | undefined, fresh: ChatMessage[]): ChatMessage[] {
  if (!cached || cached.length === 0) return fresh;
  if (fresh.length === 0) return [];
  const ids = fresh.map((m) => m.id);
  const minId = Math.min(...ids);
  const maxId = Math.max(...ids);
  return [
    ...cached.filter((m) => m.id < minId),
    ...fresh,
    ...cached.filter((m) => m.id > maxId),
  ];
}

/** Messages per history page (the server's default `limit`). */
export const HISTORY_PAGE = 50;
/** How long a "X está escribiendo…" ping lasts without a new one. */
export const TYPING_TTL_MS = 6000;

export interface ChannelHistory {
  /** The latest page has been loaded at least once. */
  loaded: boolean;
  /** There are older messages on the server than the oldest one loaded. */
  hasMore: boolean;
}

/** Login/register error text; 429 = too many failed attempts (backend rate limit). */
function authErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.status === 429) {
    return 'Demasiados intentos fallidos. Espera unos minutos y vuelve a intentarlo.';
  }
  return err instanceof ApiError ? err.message : fallback;
}

/** True when the channel's content may be loaded and shown (not NSFW, or its warning accepted). */
export function canViewChannel(list: Channel[], accepted: ReadonlySet<number>, channelId: number): boolean {
  const channel = list.find((c) => c.id === channelId);
  return !channel?.nsfw || accepted.has(channelId);
}

/** First text channel that opens without the NSFW warning (else the first text channel at all). */
function firstOpenTextChannel(
  list: Channel[],
  accepted: ReadonlySet<number> = new Set(),
  except?: number,
): Channel | undefined {
  const texts = list.filter((c) => c.type === 'text' && c.id !== except);
  return texts.find((c) => !c.nsfw || accepted.has(c.id)) ?? (except === undefined ? texts[0] : undefined);
}

export function useRoomStore() {
  const [user, setUser] = useState<User | null>(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const [channels, setChannels] = useState<Channel[]>([]);
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  const [activeChannelId, setActiveChannelId] = useState<number | null>(null);
  /**
   * NSFW channels whose warning this user accepted. Kept on the server (per user and channel), so
   * the choice follows the user to every device and the server can withhold the content until then.
   */
  const [nsfwAccepted, setNsfwAccepted] = useState<ReadonlySet<number>>(() => new Set());
  const nsfwAcceptedRef = useRef(nsfwAccepted);
  nsfwAcceptedRef.current = nsfwAccepted;
  /** The first request for the accepted NSFW channels has finished (successfully or not). */
  const [nsfwAcksLoaded, setNsfwAcksLoaded] = useState(false);
  /** Where the user was before opening the current text channel («Volver» of the NSFW warning). */
  const previousPlaceRef = useRef<{ view: ActiveView; channelId: number | null } | null>(null);
  const [activeVoiceChannelId, setActiveVoiceChannelId] = useState<number | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>('chat');
  const [nekoEnabled, setNekoEnabled] = useState(true);

  const [messagesByChannel, setMessagesByChannel] = useState<Record<number, ChatMessage[]>>({});
  const [pinsByChannel, setPinsByChannel] = useState<Record<number, ChatMessage[]>>({});
  const [historyByChannel, setHistoryByChannel] = useState<Record<number, ChannelHistory>>({});
  /** Last message read per text channel (persisted on the server, per user). */
  const [lastReadByChannel, setLastReadByChannel] = useState<Record<number, number>>({});
  /** The first read-state request has finished (successfully or not). */
  const [readStatesLoaded, setReadStatesLoaded] = useState(false);
  const [typingByChannel, setTypingByChannel] = useState<Record<number, Array<TypingUser & { until: number }>>>({});
  const messagesRef = useRef(messagesByChannel);
  messagesRef.current = messagesByChannel;
  const lastReadRef = useRef(lastReadByChannel);
  lastReadRef.current = lastReadByChannel;
  const loadingOlderRef = useRef<Map<number, Promise<ChatMessage[]>>>(new Map());
  const [onlineUsers, setOnlineUsers] = useState<PresenceUser[]>([]);
  const [playlist, setPlaylist] = useState<PlaylistState>(INITIAL_PLAYLIST);
  const [playlistJoined, setPlaylistJoined] = useState(false);
  const [jellyfin, setJellyfin] = useState<JellyfinState>(INITIAL_JELLYFIN);
  const [jellyfinError, setJellyfinError] = useState<string | null>(null);

  const [wsStatus, setWsStatus] = useState<WsStatus>('disconnected');
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const [incomingRing, setIncomingRing] = useState<IncomingRing | null>(null);
  const [appError, setAppError] = useState<string | null>(null);
  const [playlistError, setPlaylistError] = useState<string | null>(null);
  // Errors are shown as text (toast / banner); the sound only accompanies them.
  useEffect(() => {
    if (appError) feedback('error');
  }, [appError]);
  useEffect(() => {
    if (playlistError) feedback('error');
  }, [playlistError]);

  const [stickerCooldownUntil, setStickerCooldownUntil] = useState(0);
  const stickerListenersRef = useRef<Set<(reaction: StickerReaction) => void>>(new Set());
  const whiteboardListenersRef = useRef<Set<(msg: WhiteboardWsMessage) => void>>(new Set());

  /** Unread messages per text channel (this session): new messages from others while not looking. */
  const [unreadByChannel, setUnreadByChannel] = useState<Record<number, number>>({});
  /** Text channel the user is looking at right now (null while in voice/playlist/browser). */
  const viewingChannelRef = useRef<number | null>(null);
  const countedUnreadRef = useRef<Set<number>>(new Set());
  const userIdRef = useRef<number | null>(null);
  userIdRef.current = user?.id ?? null;

  const wsRef = useRef<WebSocket | null>(null);
  const loadedChannelsRef = useRef<Set<number>>(new Set());
  const activeVoiceRef = useRef<number | null>(null);
  activeVoiceRef.current = activeVoiceChannelId;
  const activeChannelRef = useRef<number | null>(null);
  activeChannelRef.current = activeChannelId;
  /** Chat sends waiting for the server's ack, by clientId. */
  const pendingSendsRef = useRef<Map<string, PendingSend>>(new Map());

  const settleSend = useCallback((clientId: string, err?: Error) => {
    const pending = pendingSendsRef.current.get(clientId);
    if (!pending) return;
    pendingSendsRef.current.delete(clientId);
    window.clearTimeout(pending.timer);
    if (err) pending.reject(err);
    else pending.resolve();
  }, []);

  const failAllSends = useCallback(
    (message: string) => {
      for (const clientId of [...pendingSendsRef.current.keys()]) settleSend(clientId, new Error(message));
    },
    [settleSend],
  );

  const loadMessages = useCallback(async (channelId: number) => {
    // Nothing of a NSFW channel is requested until its warning has been accepted.
    if (!canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId)) return;
    try {
      const history = await api.getChannelMessages(channelId);
      loadedChannelsRef.current.add(channelId);
      const cached = messagesRef.current[channelId] ?? [];
      const keepsOlder = history.length > 0 && cached.some((m) => m.id < history[0]!.id);
      setHistoryByChannel((prev) => ({
        ...prev,
        [channelId]: {
          loaded: true,
          hasMore: keepsOlder ? (prev[channelId]?.hasMore ?? true) : history.length >= HISTORY_PAGE,
        },
      }));
      setMessagesByChannel((prev) => ({
        ...prev,
        [channelId]: mergeHistory(prev[channelId], history),
      }));
      api
        .getChannelPins(channelId)
        .then((pins) => setPinsByChannel((prev) => ({ ...prev, [channelId]: pins })))
        .catch(() => undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo cargar el historial del canal';
      setAppError(msg);
    }
  }, []);

  /** Loads the page of history before the oldest loaded message; resolves with that page. */
  const loadOlderMessages = useCallback((channelId: number): Promise<ChatMessage[]> => {
    const running = loadingOlderRef.current.get(channelId);
    if (running) return running;
    const oldest = messagesRef.current[channelId]?.[0]?.id;
    if (oldest === undefined) return Promise.resolve([]);
    const job = api
      .getChannelMessages(channelId, oldest)
      .then((page) => {
        setHistoryByChannel((prev) => ({
          ...prev,
          [channelId]: { loaded: true, hasMore: page.length >= HISTORY_PAGE },
        }));
        if (page.length > 0) {
          setMessagesByChannel((prev) => {
            const existing = prev[channelId] ?? [];
            const known = new Set(existing.map((m) => m.id));
            return { ...prev, [channelId]: [...page.filter((m) => !known.has(m.id)), ...existing] };
          });
        }
        return page;
      })
      .catch((err: unknown) => {
        setAppError(err instanceof Error ? err.message : 'No se pudo cargar el historial anterior');
        return [] as ChatMessage[];
      })
      .finally(() => loadingOlderRef.current.delete(channelId));
    loadingOlderRef.current.set(channelId, job);
    return job;
  }, []);

  /** Read markers and unread counts from the server (what arrived while this user was away). */
  const refreshReadStates = useCallback(async () => {
    try {
      const reads = await api.getReadStates();
      setLastReadByChannel((prev) => {
        const next = { ...prev };
        for (const r of reads) next[r.channelId] = Math.max(next[r.channelId] ?? 0, r.lastReadId);
        return next;
      });
      setUnreadByChannel((prev) => {
        const next = { ...prev };
        for (const r of reads) {
          const looking =
            viewingChannelRef.current === r.channelId &&
            (typeof document === 'undefined' || document.visibilityState !== 'hidden');
          if (r.unread > 0 && !looking) next[r.channelId] = Math.max(next[r.channelId] ?? 0, r.unread);
        }
        return next;
      });
    } catch {
      // Without read states the chat still works: it just opens at the bottom.
    } finally {
      setReadStatesLoaded(true);
    }
  }, []);

  /** Moves this user's read marker in a channel forward (local at once, then on the server). */
  const markChannelRead = useCallback((channelId: number, messageId: number) => {
    if ((lastReadRef.current[channelId] ?? 0) >= messageId) return;
    lastReadRef.current = { ...lastReadRef.current, [channelId]: messageId };
    setLastReadByChannel((prev) =>
      (prev[channelId] ?? 0) >= messageId ? prev : { ...prev, [channelId]: messageId },
    );
    api.markChannelRead(channelId, messageId).catch(() => undefined);
  }, []);

  const refreshChannels = useCallback(async () => {
    const list = await api.listChannels();
    setChannels(list);
    setActiveChannelId((prev) => {
      if (prev !== null && list.some((c) => c.id === prev)) {
        return prev;
      }
      const firstText = firstOpenTextChannel(list) ?? list[0] ?? null;
      return firstText ? firstText.id : null;
    });
  }, []);

  const refreshNsfwAcks = useCallback(async () => {
    try {
      const ids = await api.getNsfwAcks();
      setNsfwAccepted((prev) => new Set([...prev, ...ids]));
    } catch {
      // Without the list every NSFW channel simply asks again.
    } finally {
      setNsfwAcksLoaded(true);
    }
  }, []);

  // Bootstrap existing cookie session
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const currentUser = await api.me();
        if (active) {
          setUser(currentUser);
        }
      } catch (err) {
        if (active) {
          setAuthError(err instanceof Error ? err.message : 'Error comprobando sesión');
        }
      } finally {
        if (active) {
          setAuthChecking(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Load channels once authenticated
  useEffect(() => {
    if (!user) {
      setChannels([]);
      setActiveChannelId(null);
      setActiveVoiceChannelId(null);
      setMessagesByChannel({});
      setOnlineUsers([]);
      setPlaylist(INITIAL_PLAYLIST);
      setPlaylistJoined(false);
      setPinsByChannel({});
      setHistoryByChannel({});
      setLastReadByChannel({});
      setReadStatesLoaded(false);
      setTypingByChannel({});
      setUnreadByChannel({});
      setNsfwAccepted(new Set());
      setNsfwAcksLoaded(false);
      previousPlaceRef.current = null;
      loadedChannelsRef.current.clear();
      clearChatDrafts();
      return;
    }

    refreshChannels().catch((err) => {
      setAppError(err instanceof Error ? err.message : 'Error cargando canales');
    });
    void refreshReadStates();
    void refreshNsfwAcks();
  }, [user, refreshChannels, refreshReadStates, refreshNsfwAcks]);

  // Load message history when activeChannelId changes
  useEffect(() => {
    if (!user || activeChannelId === null) return;
    if (!canViewChannel(channels, nsfwAccepted, activeChannelId)) return;
    if (!loadedChannelsRef.current.has(activeChannelId)) {
      void loadMessages(activeChannelId);
    }
  }, [user, activeChannelId, channels, nsfwAccepted, loadMessages]);

  // WebSocket lifecycle with exponential backoff (stops on 4001 unauthorized)
  useEffect(() => {
    if (!user) {
      setWsStatus((prev) => (prev === 'unauthorized' ? 'unauthorized' : 'disconnected'));
      return;
    }

    let disposed = false;
    let attempt = 0;
    let reconnectTimer: number | undefined;
    // Set when an open connection drops, so the next successful open plays "señal recuperada".
    let dropped = false;

    const connect = () => {
      if (disposed) return;
      setWsStatus('connecting');
      const socket = new WebSocket(buildWebSocketUrl());
      let opened = false;
      wsRef.current = socket;

      socket.onopen = () => {
        if (disposed) {
          socket.close();
          return;
        }
        attempt = 0;
        opened = true;
        setWsStatus('connected');
        if (dropped) {
          dropped = false;
          feedback('reconnect');
          // Whatever happened while offline (new, edited, deleted messages) was not pushed to us:
          // re-read the channel on screen and let the others reload when opened again.
          const current = activeChannelRef.current;
          loadedChannelsRef.current = new Set();
          if (current !== null) void loadMessages(current);
          void refreshReadStates();
        }
        if (activeVoiceRef.current !== null) {
          socket.send(JSON.stringify({ type: 'voice:join', channelId: activeVoiceRef.current }));
        }
      };

      socket.onmessage = (event) => {
        try {
          const data = JSON.parse(String(event.data)) as Record<string, unknown>;
          const type = data.type;

          if (typeof data.serverNowMs === 'number') {
            setServerClockOffsetMs(data.serverNowMs - Date.now());
          }

          if (
            typeof type === 'string' &&
            (type.startsWith('whiteboard:') ||
              (type === 'error' && typeof data.requestType === 'string' && data.requestType.startsWith('whiteboard:')))
          ) {
            for (const listener of whiteboardListenersRef.current) listener(data as WhiteboardWsMessage);
            return;
          }

          if (type === 'chat:ack') {
            if (typeof data.clientId === 'string') settleSend(data.clientId);
          } else if (type === 'chat:message') {
            const msg = normalizeMessage(data);
            if (typeof data.clientId === 'string' && msg.userId === userIdRef.current) settleSend(data.clientId);
            const looking =
              viewingChannelRef.current === msg.channelId &&
              (typeof document === 'undefined' || document.visibilityState !== 'hidden');
            if (msg.userId !== userIdRef.current && !looking && !countedUnreadRef.current.has(msg.id)) {
              countedUnreadRef.current.add(msg.id);
              if (countedUnreadRef.current.size > 500) {
                countedUnreadRef.current = new Set([...countedUnreadRef.current].slice(-200));
              }
              setUnreadByChannel((prev) => ({ ...prev, [msg.channelId]: (prev[msg.channelId] ?? 0) + 1 }));
              feedback('message');
            }
            setTypingByChannel((prev) => {
              const list = prev[msg.channelId];
              if (!list?.some((t) => t.userId === msg.userId)) return prev;
              return { ...prev, [msg.channelId]: list.filter((t) => t.userId !== msg.userId) };
            });
            setMessagesByChannel((prev) => {
              const existing = prev[msg.channelId] ?? [];
              if (existing.some((m) => m.id === msg.id)) {
                return prev;
              }
              return {
                ...prev,
                [msg.channelId]: [...existing, msg],
              };
            });
          } else if (type === 'chat:activity') {
            // New message in a NSFW channel not accepted yet: only the unread badge, never content.
            const channelId = Number(data.channelId);
            const messageId = Number(data.messageId);
            if (
              Number.isInteger(channelId) &&
              Number.isInteger(messageId) &&
              Number(data.userId) !== userIdRef.current &&
              !countedUnreadRef.current.has(messageId)
            ) {
              countedUnreadRef.current.add(messageId);
              setUnreadByChannel((prev) => ({ ...prev, [channelId]: (prev[channelId] ?? 0) + 1 }));
              feedback('message');
            }
          } else if (type === 'chat:typing') {
            const channelId = Number(data.channelId);
            const userId = Number(data.userId);
            if (Number.isInteger(channelId) && Number.isInteger(userId) && userId !== userIdRef.current) {
              const entry = { userId, username: String(data.username ?? ''), until: Date.now() + TYPING_TTL_MS };
              setTypingByChannel((prev) => ({
                ...prev,
                [channelId]: [...(prev[channelId] ?? []).filter((t) => t.userId !== userId), entry],
              }));
            }
          } else if (type === 'chat:edited') {
            const channelId = Number(data.channelId);
            const messageId = Number(data.messageId);
            const patch = (list: ChatMessage[] | undefined) =>
              list?.map((m) =>
                m.id === messageId ? { ...m, content: String(data.content ?? ''), editedAt: Number(data.editedAt) } : m,
              );
            setMessagesByChannel((prev) => (prev[channelId] ? { ...prev, [channelId]: patch(prev[channelId])! } : prev));
            setPinsByChannel((prev) => (prev[channelId] ? { ...prev, [channelId]: patch(prev[channelId])! } : prev));
          } else if (type === 'chat:reactions') {
            const channelId = Number(data.channelId);
            const messageId = Number(data.messageId);
            const reactions = Array.isArray(data.reactions) ? (data.reactions as ChatMessage['reactions']) : [];
            setMessagesByChannel((prev) =>
              prev[channelId]
                ? { ...prev, [channelId]: prev[channelId]!.map((m) => (m.id === messageId ? { ...m, reactions } : m)) }
                : prev,
            );
          } else if (type === 'chat:pinned') {
            const channelId = Number(data.channelId);
            const messageId = Number(data.messageId);
            const pinned = data.pinned === true;
            const message = pinned && data.message ? normalizeMessage(data.message) : null;
            setMessagesByChannel((prev) =>
              prev[channelId]
                ? {
                    ...prev,
                    [channelId]: prev[channelId]!.map((m) =>
                      m.id === messageId ? { ...m, pinnedAt: pinned ? (message?.pinnedAt ?? Date.now()) : null } : m,
                    ),
                  }
                : prev,
            );
            setPinsByChannel((prev) => {
              const rest = (prev[channelId] ?? []).filter((m) => m.id !== messageId);
              return { ...prev, [channelId]: message ? [message, ...rest] : rest };
            });
          } else if (type === 'chat:deleted') {
            setPinsByChannel((prev) => {
              const channelId = Number(data.channelId);
              return prev[channelId]
                ? { ...prev, [channelId]: prev[channelId]!.filter((m) => m.id !== Number(data.messageId)) }
                : prev;
            });
            const channelId = Number(data.channelId);
            const messageId = Number(data.messageId);
            setMessagesByChannel((prev) => {
              const existing = prev[channelId];
              if (!existing) return prev;
              // Replies to the deleted message now quote "mensaje eliminado".
              const next = existing
                .filter((m) => m.id !== messageId)
                .map((m) => (m.replyToId === messageId && m.reply ? { ...m, reply: null } : m));
              return { ...prev, [channelId]: next };
            });
          } else if (type === 'user:updated' && data.user && typeof data.user === 'object') {
            // Someone changed their display name or avatar: rename what is already on screen.
            const changed = data.user as { id?: unknown; username?: unknown; avatarUrl?: unknown };
            const userId = Number(changed.id);
            const username = typeof changed.username === 'string' ? changed.username : '';
            if (Number.isInteger(userId) && username) {
              const avatarUrl = typeof changed.avatarUrl === 'string' ? changed.avatarUrl : null;
              const rename = (m: ChatMessage): ChatMessage => {
                const own = m.userId === userId;
                const reply = m.reply && m.reply.userId === userId ? { ...m.reply, username } : m.reply;
                const reactions = m.reactions?.some((r) => r.users.some((u) => u.id === userId))
                  ? m.reactions.map((r) => ({ ...r, users: r.users.map((u) => (u.id === userId ? { ...u, username } : u)) }))
                  : m.reactions;
                if (!own && reply === m.reply && reactions === m.reactions) return m;
                return { ...m, ...(own ? { username, avatarUrl } : {}), reply, reactions };
              };
              const renameAll = (prev: Record<number, ChatMessage[]>) => {
                const next: Record<number, ChatMessage[]> = {};
                for (const [key, list] of Object.entries(prev)) next[Number(key)] = list.map(rename);
                return next;
              };
              setMessagesByChannel(renameAll);
              setPinsByChannel(renameAll);
            }
          } else if (type === 'presence:state') {
            const list = Array.isArray(data.users)
              ? data.users
              : Array.isArray(data.onlineUsers)
                ? data.onlineUsers
                : [];
            setOnlineUsers(normalizePresenceList(list));
          } else if (type === 'playlist:state') {
            setPlaylist(normalizePlaylistState(data));
            setPlaylistError(null);
          } else if (type === 'jellyfin:state') {
            setJellyfin(normalizeJellyfinState(data));
            setJellyfinError(null);
          } else if (type === 'sticker:reaction') {
            const reaction = normalizeStickerReaction(data);
            if (reaction) for (const listener of stickerListenersRef.current) listener(reaction);
          } else if (type === 'voice:ring') {
            setIncomingRing({
              ringId: Number(data.ringId ?? Date.now()),
              channelId: Number(data.channelId ?? 0),
              channelName: String(data.channelName ?? 'Sala de voz'),
              fromUsername: String(data.fromUsername ?? 'Alguien'),
              audioUrl: String(data.audioUrl ?? ''),
            });
          } else if (type === 'hello') {
            // hello carries the brand and server feature flags so clients catch up on connect/reconnect.
            if (data.brand) setBrand(data.brand);
            if (typeof data.nekoEnabled === 'boolean') {
              setNekoEnabled(data.nekoEnabled);
              if (!data.nekoEnabled) {
                setActiveView((current) => (current === 'neko' ? 'chat' : current));
              }
            }
          } else if (type === 'brand:updated') {
            setBrand(data.brand);
          } else if (type === 'channels:updated' && Array.isArray(data.channels)) {
            const nextList = data.channels.map(normalizeChannel);
            // A channel just marked NSFW asks everyone again (the server forgot the confirmations):
            // drop what this client had of it until the warning is accepted.
            const newlyNsfw = nextList
              .filter((c) => c.nsfw && channelsRef.current.some((old) => old.id === c.id && !old.nsfw))
              .map((c) => c.id);
            if (newlyNsfw.length > 0) {
              const drop = <T,>(prev: Record<number, T>) => {
                const next = { ...prev };
                for (const id of newlyNsfw) delete next[id];
                return next;
              };
              for (const id of newlyNsfw) loadedChannelsRef.current.delete(id);
              setNsfwAccepted((prev) => new Set([...prev].filter((id) => !newlyNsfw.includes(id))));
              setMessagesByChannel(drop);
              setPinsByChannel(drop);
              setHistoryByChannel(drop);
              setTypingByChannel(drop);
            }
            setChannels(nextList);
            setActiveChannelId((current) => {
              if (current !== null && nextList.some((c) => c.id === current)) return current;
              const fallback = firstOpenTextChannel(nextList) ?? nextList[0] ?? null;
              return fallback ? fallback.id : null;
            });
            setActiveVoiceChannelId((current) =>
              current !== null && nextList.some((c) => c.id === current) ? current : null,
            );
          } else if (type === 'channel:created') {
            const created = normalizeChannel(data);
            if (created.id) {
              setChannels((prev) =>
                prev.some((c) => c.id === created.id) ? prev : [...prev, created],
              );
            }
          } else if (type === 'channel:deleted') {
            const deletedId = Number(data.channelId ?? data.id ?? 0);
            if (deletedId) {
              setChannels((prev) => {
                const next = prev.filter((c) => c.id !== deletedId);
                setActiveChannelId((current) => {
                  if (current !== deletedId) return current;
                  const fallback = next.find((c) => c.type === 'text') ?? next[0] ?? null;
                  return fallback ? fallback.id : null;
                });
                return next;
              });
              setActiveVoiceChannelId((current) => (current === deletedId ? null : current));
            }
          } else if (type === 'error') {
            const code = typeof data.code === 'string' ? data.code : '';
            const requestType = typeof data.requestType === 'string' ? data.requestType : '';
            const errMsg =
              typeof data.message === 'string'
                ? data.message
                : code === 'INVALID_URL'
                  ? 'URL inválida: solo se permiten enlaces http:// o https://'
                  : 'Error en tiempo real';
            if (requestType === 'sticker:react' && code !== 'COOLDOWN') setStickerCooldownUntil(0);
            if (requestType.startsWith('jellyfin:')) {
              setJellyfinError(errMsg);
              return;
            }
            if (requestType === 'chat:send' && typeof data.clientId === 'string') {
              // Shown by the composer, which keeps the draft.
              settleSend(data.clientId, new Error(errMsg));
            } else if (code === 'RATE_LIMITED' && !requestType && pendingSendsRef.current.size > 0) {
              failAllSends('Vas demasiado rápido: espera un momento y vuelve a enviar.');
            } else if (code === 'COOLDOWN' && requestType === 'sticker:react') {
              const wait = typeof data.retryAfterMs === 'number' ? data.retryAfterMs : STICKER_COOLDOWN_MS;
              setStickerCooldownUntil(Date.now() + Math.max(0, wait));
            } else if (
              code === 'INVALID_URL' ||
              code === 'QUEUE_FULL' ||
              requestType.startsWith('playlist:')
            ) {
              setPlaylistError(errMsg);
            } else {
              setAppError(errMsg);
            }
          }
        } catch {
          // Ignore malformed JSON frames
        }
      };

      socket.onclose = (event) => {
        if (wsRef.current === socket) {
          wsRef.current = null;
        }
        if (disposed) return;
        failAllSends(
          'Se perdió la conexión antes de que el servidor confirmara el envío. Tu mensaje sigue aquí: pulsa enviar para reintentar.',
        );

        if (SESSION_CLOSE_CODES.has(event.code)) {
          // The server ended this session (expired, revoked or closed from another device).
          setWsStatus('unauthorized');
          setUser(null);
          setAuthError(
            /revoc|revok|logout|cerr/i.test(String(event.reason ?? ''))
              ? 'Tu sesión se cerró. Inicia sesión de nuevo.'
              : 'Tu sesión expiró. Inicia sesión de nuevo.',
          );
          return;
        }

        setWsStatus('disconnected');
        if (opened && !dropped) {
          dropped = true;
          feedback('disconnect');
        }
        const delayMs = Math.min(10000, 1000 * 2 ** attempt);
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [user, loadMessages, settleSend, failAllSends, refreshReadStates]);

  const sendWs = useCallback((payload: ClientWsMessage): boolean => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setAppError('WebSocket desconectado. Esperando reconexión...');
      return false;
    }
    socket.send(JSON.stringify(payload));
    return true;
  }, []);

  // "Escribiendo…" entries expire on their own: wake up at the next expiry and drop them.
  useEffect(() => {
    const all = Object.values(typingByChannel).flat();
    if (all.length === 0) return;
    const next = Math.min(...all.map((t) => t.until));
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setTypingByChannel((prev) => {
        const out: typeof prev = {};
        for (const [id, list] of Object.entries(prev)) {
          const alive = list.filter((t) => t.until > now);
          if (alive.length > 0) out[Number(id)] = alive;
        }
        return out;
      });
    }, Math.max(50, next - Date.now() + 20));
    return () => window.clearTimeout(timer);
  }, [typingByChannel]);

  /** Tells the others this user is writing in a channel (silently skipped while offline). */
  const sendTyping = useCallback((channelId: number) => {
    const socket = wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'chat:typing', channelId } satisfies ClientWsMessage));
    }
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      const loggedIn = await api.login({ username, password });
      setUser(loggedIn);
    } catch (err) {
      setAuthError(authErrorMessage(err, 'No se pudo iniciar sesión'));
      throw err;
    } finally {
      setAuthSubmitting(false);
    }
  }, []);

  const register = useCallback(
    async (username: string, password: string, inviteCode: string) => {
      setAuthSubmitting(true);
      setAuthError(null);
      try {
        const created = await api.register({ username, password, inviteCode });
        setUser(created);
      } catch (err) {
        setAuthError(authErrorMessage(err, 'No se pudo completar el registro'));
        throw err;
      } finally {
        setAuthSubmitting(false);
      }
    },
    [],
  );

  /**
   * Logs out only once the server confirmed it: if the request fails (no network, server down)
   * the session is still valid and would come back on reload, so we say so and stay signed in.
   * A 401 means the session was already gone, which is just as good.
   */
  const logout = useCallback(async () => {
    setLogoutPending(true);
    setLogoutError(null);
    try {
      await api.logout();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setLogoutError('No se pudo cerrar la sesión: el servidor no respondió. Sigues conectado; vuelve a intentarlo.');
        return;
      }
    } finally {
      setLogoutPending(false);
    }
    setWsStatus('disconnected');
    setUser(null);
    setPlaylistJoined(false);
    setActiveVoiceChannelId(null);
    setAuthError(null);
  }, []);

  const clearUnread = useCallback((channelId: number) => {
    setUnreadByChannel((prev) => {
      if (!prev[channelId]) return prev;
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
  }, []);

  /** Called by the UI with the text channel on screen (or null); reading it clears its count. */
  const setViewingTextChannel = useCallback(
    (channelId: number | null) => {
      viewingChannelRef.current = channelId;
      if (channelId !== null && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
        clearUnread(channelId);
      }
    },
    [clearUnread],
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisible = () => {
      const id = viewingChannelRef.current;
      if (document.visibilityState !== 'hidden' && id !== null) clearUnread(id);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [clearUnread]);

  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const selectTextChannel = useCallback((channelId: number) => {
    const here = activeChannelRef.current;
    if (activeViewRef.current !== 'chat' || here !== channelId) {
      previousPlaceRef.current = { view: activeViewRef.current, channelId: here };
    }
    setActiveChannelId(channelId);
    setActiveView('chat');
  }, []);

  /** «Entrar» of the NSFW warning: remembered on the server, then the channel loads. */
  const acceptNsfwChannel = useCallback(async (channelId: number) => {
    try {
      await api.acceptNsfwChannel(channelId);
      setNsfwAccepted((prev) => new Set([...prev, channelId]));
    } catch (err) {
      setAppError(err instanceof Error ? err.message : 'No se pudo confirmar el aviso');
    }
  }, []);

  /** «Volver» of the NSFW warning: back to where the user was before (nothing is loaded). */
  const leaveNsfwChannel = useCallback((channelId: number) => {
    const list = channelsRef.current;
    const accepted = nsfwAcceptedRef.current;
    const previous = previousPlaceRef.current;
    previousPlaceRef.current = null;
    if (previous && previous.view !== 'chat') {
      // Back to the activity (playlist, voice…); the chat keeps a channel that can be shown.
      const open = firstOpenTextChannel(list, accepted, channelId);
      if (previous.channelId !== null && previous.channelId !== channelId && canViewChannel(list, accepted, previous.channelId)) {
        setActiveChannelId(previous.channelId);
      } else if (open) {
        setActiveChannelId(open.id);
      }
      setActiveView(previous.view);
      return;
    }
    const target =
      previous?.channelId !== undefined &&
      previous.channelId !== null &&
      previous.channelId !== channelId &&
      list.some((c) => c.id === previous.channelId && c.type === 'text') &&
      canViewChannel(list, accepted, previous.channelId)
        ? previous.channelId
        : firstOpenTextChannel(list, accepted, channelId)?.id ?? null;
    if (target !== null) {
      setActiveChannelId(target);
      setActiveView('chat');
    } else {
      // No other text channel to show: leave the chat for the shared activities.
      setActiveView('playlist');
    }
  }, []);

  /** Admin: marks or unmarks a text channel as NSFW. */
  const setChannelNsfw = useCallback(async (channelId: number, nsfw: boolean) => {
    try {
      const updated = await api.setChannelNsfw(channelId, nsfw);
      setChannels((prev) => prev.map((c) => (c.id === channelId ? { ...c, nsfw: updated.nsfw ?? nsfw } : c)));
    } catch (err) {
      setAppError(err instanceof Error ? err.message : 'No se pudo cambiar el canal');
    }
  }, []);

  const joinVoiceChannel = useCallback(
    (channelId: number) => {
      setActiveVoiceChannelId(channelId);
      setActiveView('voice');
      setIncomingRing((prev) => (prev?.channelId === channelId ? null : prev));
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'voice:join', channelId }));
      }
    },
    [],
  );

  const ringAllInVoice = useCallback(
    (channelId: number) => {
      sendWs({ type: 'voice:ring-all', channelId });
    },
    [sendWs],
  );

  const dismissIncomingRing = useCallback(() => {
    setIncomingRing(null);
  }, []);

  const leaveVoiceChannel = useCallback(() => {
    setActiveVoiceChannelId(null);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'voice:leave' }));
    }
  }, []);

  const createChannel = useCallback(async (name: string, type: ChannelType, nsfw = false) => {
    const created = await api.createChannel(nsfw ? { name, type, nsfw: true } : { name, type });
    setChannels((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]));
    if (created.type === 'text') {
      previousPlaceRef.current = { view: activeViewRef.current, channelId: activeChannelRef.current };
      setActiveChannelId(created.id);
      setActiveView('chat');
    }
  }, []);

  const deleteChannel = useCallback(
    async (channelId: number) => {
      try {
        await api.deleteChannel(channelId);
        setChannels((prev) => {
          const next = prev.filter((c) => c.id !== channelId);
          if (activeChannelId === channelId) {
            const fallback = firstOpenTextChannel(next, nsfwAcceptedRef.current) ?? next[0] ?? null;
            setActiveChannelId(fallback ? fallback.id : null);
          }
          return next;
        });
        if (activeVoiceChannelId === channelId) {
          setActiveVoiceChannelId(null);
        }
      } catch (err) {
        setAppError(err instanceof Error ? err.message : 'No se pudo eliminar el canal');
      }
    },
    [activeChannelId, activeVoiceChannelId],
  );

  /**
   * Sends a chat message and resolves once the server confirms it (its broadcast or `chat:ack`
   * carries our clientId). Rejects on a server error, a dropped connection or no answer in
   * CHAT_ACK_TIMEOUT_MS; retrying with the same clientId never creates a second message.
   */
  const sendChatMessage = useCallback(
    (
      channelId: number,
      content: string,
      attachmentUrl?: string,
      replyTo?: number,
      clientId: string = newClientId(),
    ): Promise<void> => {
      const trimmed = content.trim();
      if (!trimmed && !attachmentUrl) return Promise.resolve();
      const socket = wsRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('Sin conexión con el servidor. Tu mensaje sigue aquí: envíalo al reconectar.'));
      }
      settleSend(clientId, new Error('Reintentando'));
      return new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(
          () =>
            settleSend(
              clientId,
              new Error('El servidor no confirmó el envío. Tu mensaje sigue aquí: pulsa enviar para reintentar.'),
            ),
          CHAT_ACK_TIMEOUT_MS,
        );
        pendingSendsRef.current.set(clientId, { resolve, reject, timer });
        socket.send(
          JSON.stringify({
            type: 'chat:send',
            channelId,
            content: trimmed,
            ...(attachmentUrl ? { attachmentUrl } : {}),
            ...(replyTo ? { replyTo } : {}),
            clientId,
          } satisfies ClientWsMessage),
        );
      });
    },
    [settleSend],
  );

  const editChatMessage = useCallback(
    (messageId: number, content: string) => {
      sendWs({ type: 'chat:edit', messageId, content });
    },
    [sendWs],
  );

  const reactToMessage = useCallback(
    (messageId: number, reaction: { emoji?: string; stickerId?: string }) => {
      sendWs({ type: 'chat:react', messageId, ...reaction });
    },
    [sendWs],
  );

  const pinChatMessage = useCallback(
    (messageId: number, pinned: boolean) => {
      sendWs({ type: 'chat:pin', messageId, pinned });
    },
    [sendWs],
  );

  const deleteChatMessage = useCallback(
    (messageId: number) => {
      sendWs({ type: 'chat:delete', messageId });
    },
    [sendWs],
  );

  const addPlaylistItem = useCallback(
    (url: string, title?: string) => {
      setPlaylistError(null);
      if (sendWs({ type: 'playlist:add', url: url.trim(), title: title?.trim() || undefined })) feedback('queueAdd');
    },
    [sendWs],
  );

  const addPlaylistItems = useCallback(
    (items: Array<{ url: string; title?: string }>, play = false) => {
      if (items.length === 0) return;
      setPlaylistError(null);
      // One message (one server transaction + one broadcast) unless it would exceed the WS frame limit.
      const chunks = chunkPlaylistItems(items.map((i) => ({ url: i.url, title: i.title })));
      feedback('queueAdd');
      chunks.forEach((chunk, i) => {
        sendWs({ type: 'playlist:addMany', items: chunk, play: play && i === 0 });
      });
    },
    [sendWs],
  );

  const controlPlaylist = useCallback(
    (
      action: 'play' | 'pause' | 'seek' | 'next' | 'prev' | 'select',
      opts?: { positionSec?: number; index?: number },
    ) => {
      if (sendWs({ type: 'playlist:control', action, ...opts }) && (action === 'next' || action === 'prev')) {
        feedback(action);
      }
    },
    [sendWs],
  );

  /** Shared play/pause/seek/stop/next of the Jellyfin activity (titles are picked/queued over REST). */
  const controlJellyfin = useCallback(
    (action: 'play' | 'pause' | 'seek' | 'stop' | 'next', positionSec?: number) => {
      sendWs({ type: 'jellyfin:control', action, ...(positionSec !== undefined ? { positionSec } : {}) });
    },
    [sendWs],
  );

  /** Queue edits and end-of-title reports of the Jellyfin activity. */
  const sendJellyfin = useCallback((message: JellyfinWsMessage) => sendWs(message), [sendWs]);

  const removePlaylistItem = useCallback(
    (itemId: string | number) => {
      if (sendWs({ type: 'playlist:remove', itemId })) feedback('queueRemove');
    },
    [sendWs],
  );

  const movePlaylistItem = useCallback(
    (itemId: string | number, toIndex: number) => {
      sendWs({ type: 'playlist:move', itemId, toIndex });
    },
    [sendWs],
  );

  const clearPlaylist = useCallback(() => {
    if (sendWs({ type: 'playlist:clear' })) feedback('queueRemove');
  }, [sendWs]);

  /** Mixes the whole queue on the server; the current track stays first and keeps playing. */
  const shufflePlaylist = useCallback(() => {
    sendWs({ type: 'playlist:shuffle' });
  }, [sendWs]);

  const subscribeStickerReactions = useCallback((listener: (reaction: StickerReaction) => void) => {
    stickerListenersRef.current.add(listener);
    return () => {
      stickerListenersRef.current.delete(listener);
    };
  }, []);

  const sendStickerReaction = useCallback(
    (stickerId: string, streamId?: string) => {
      const payload: ClientWsMessage = streamId
        ? { type: 'sticker:react', stickerId, streamId }
        : { type: 'sticker:react', stickerId };
      if (sendWs(payload)) {
        feedback('react');
        setStickerCooldownUntil(Date.now() + STICKER_COOLDOWN_MS);
      }
    },
    [sendWs],
  );

  const subscribeWhiteboard = useCallback((listener: (msg: WhiteboardWsMessage) => void) => {
    whiteboardListenersRef.current.add(listener);
    return () => {
      whiteboardListenersRef.current.delete(listener);
    };
  }, []);

  /** Sends a `whiteboard:*` message; silent when offline (the panel re-syncs on reconnect). */
  const sendWhiteboard = useCallback((payload: WhiteboardWsMessage): boolean => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(payload));
    return true;
  }, []);

  const joinPlaylist = useCallback(() => {
    setPlaylistJoined(true);
  }, []);

  const leavePlaylist = useCallback(() => {
    setPlaylistJoined(false);
  }, []);

  const notifyTrackEnded = useCallback(
    (itemId: string | number) => {
      sendWs({ type: 'playlist:ended', itemId });
    },
    [sendWs],
  );

  return {
    user,
    authChecking,
    authSubmitting,
    authError,
    channels,
    activeChannelId,
    activeVoiceChannelId,
    activeView,
    setActiveView,
    nekoEnabled,
    messagesByChannel,
    pinsByChannel,
    historyByChannel,
    loadOlderMessages,
    lastReadByChannel,
    readStatesLoaded,
    markChannelRead,
    typingByChannel,
    sendTyping,
    unreadByChannel,
    setViewingTextChannel,
    onlineUsers,
    playlist,
    playlistJoined,
    jellyfin,
    jellyfinError,
    clearJellyfinError: () => setJellyfinError(null),
    controlJellyfin,
    sendJellyfin,
    joinPlaylist,
    leavePlaylist,
    wsStatus,
    serverClockOffsetMs,
    incomingRing,
    ringAllInVoice,
    dismissIncomingRing,
    appError,
    clearAppError: () => setAppError(null),
    playlistError,
    clearPlaylistError: () => setPlaylistError(null),
    login,
    register,
    logout,
    logoutPending,
    logoutError,
    clearLogoutError: () => setLogoutError(null),
    updateProfile: async (input: {
      username?: string;
      displayName?: string | null;
      avatarUrl?: string | null;
    }) => {
      const updated = await api.updateProfile(input);
      setUser(updated);
      return updated;
    },
    selectTextChannel,
    nsfwAccepted,
    nsfwAcksLoaded,
    acceptNsfwChannel,
    leaveNsfwChannel,
    setChannelNsfw,
    joinVoiceChannel,
    leaveVoiceChannel,
    createChannel,
    deleteChannel,
    sendChatMessage,
    deleteChatMessage,
    editChatMessage,
    reactToMessage,
    pinChatMessage,
    addPlaylistItem,
    addPlaylistItems,
    controlPlaylist,
    removePlaylistItem,
    movePlaylistItem,
    clearPlaylist,
    shufflePlaylist,
    notifyTrackEnded,
    stickerCooldownUntil,
    subscribeStickerReactions,
    sendStickerReaction,
    subscribeWhiteboard,
    sendWhiteboard,
  };
}
