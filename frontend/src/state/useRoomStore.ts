import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppWindowVisible, subscribeAppWindowVisibility } from '../utils/windowVisibility.js';
import { ClockOffsetEstimator, nextPublishedOffset } from '../utils/clockOffset.js';
import {
  api,
  ApiError,
  buildWebSocketUrl,
  normalizeChannel,
  normalizeMessage,
} from '../api/client.js';
import { PLAYLIST_PATCH_VERSION, applyPlaylistPatch, receivePlaylistMessage } from './playlistSync.js';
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
import { setMentionWords } from '../utils/mentionWords.js';
import { mentionsUser } from '../utils/chatMarkdown.js';
import { onDesktopPower } from '../utils/desktopShell.js';
import { maybeNotifyMention, mentionKind } from '../utils/mentionNotices.js';
import { clearChatDrafts, newClientId } from './chatDrafts.js';
import { SESSION_CLOSE_CODES, sessionCloseMessage } from '../utils/sessionClose.js';
import { createExternalStore, type ExternalStore } from './externalStore.js';
import { emptyChatHistoryCache, forgetChatChannels, limitChatHistory } from './chatHistoryCache.js';
import { diag, installDiagLogging } from '../utils/diagLog.js';
export type { ChannelHistory } from './chatHistoryCache.js';

/** Who is writing, per text channel; entries expire at `until`. */
export type TypingByChannel = Record<number, Array<TypingUser & { until: number }>>;

export type ActiveView = 'chat' | 'voice' | 'playlist' | 'neko' | 'whiteboard' | 'jellyfin' | 'stickers';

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
      if (obj.playlistListening === true) presence.playlistListening = true;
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
  /**
   * Who is signed in, as a primitive: effects that open the WebSocket or load the session's data
   * depend on it, so a new `user` object for the same person (profile edit) does not redo them.
   */
  const signedInId = user?.id ?? null;
  const [authChecking, setAuthChecking] = useState(true);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  /** True from the moment this client asks to sign out until the next sign-in. */
  const signingOutRef = useRef(false);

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
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const activeChannelRef = useRef<number | null>(null);
  activeChannelRef.current = activeChannelId;
  const followingLatestRef = useRef<number | null>(null);

  const [chatHistory, setChatHistory] = useState(emptyChatHistoryCache);
  const { messages: messagesByChannel, pins: pinsByChannel, history: historyByChannel } = chatHistory;
  const setMessagesByChannel = useCallback((update: (prev: Record<number, ChatMessage[]>) => Record<number, ChatMessage[]>) => {
    setChatHistory((prev) => {
      const messages = update(prev.messages);
      return messages === prev.messages ? prev : { ...prev, messages };
    });
  }, []);
  const setPinsByChannel = useCallback((update: (prev: Record<number, ChatMessage[]>) => Record<number, ChatMessage[]>) => {
    const active = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
    setChatHistory((prev) => {
      const pins = update(prev.pins);
      return pins === prev.pins ? prev : limitChatHistory({ ...prev, pins }, active, false);
    });
  }, []);
  const applyHistoryLimit = useCallback(() => {
    const active = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
    const following = active !== null && followingLatestRef.current === active;
    setChatHistory((prev) => limitChatHistory(prev, active, following));
  }, []);
  const setHistoryFollowingLatest = useCallback((channelId: number, following: boolean) => {
    if (!following) {
      if (followingLatestRef.current === channelId) followingLatestRef.current = null;
      return;
    }
    if (activeChannelRef.current !== channelId || activeViewRef.current !== 'chat') return;
    if (followingLatestRef.current === channelId) return;
    followingLatestRef.current = channelId;
    applyHistoryLimit();
  }, [applyHistoryLimit]);
  /** Last message read per text channel (persisted on the server, per user). */
  const [lastReadByChannel, setLastReadByChannel] = useState<Record<number, number>>({});
  /** The first read-state request has finished (successfully or not). */
  const [readStatesLoaded, setReadStatesLoaded] = useState(false);
  /**
   * «Escribiendo…» changes every few seconds: it lives outside React state so only the chat's
   * typing line (which subscribes to it) repaints, not the whole app.
   */
  const [typingStore] = useState<ExternalStore<TypingByChannel>>(() => createExternalStore<TypingByChannel>({}));
  const setTypingByChannel = typingStore.set;
  const messagesRef = useRef(messagesByChannel);
  messagesRef.current = messagesByChannel;
  const lastReadRef = useRef(lastReadByChannel);
  lastReadRef.current = lastReadByChannel;
  const loadingOlderRef = useRef<Map<number, Promise<ChatMessage[]>>>(new Map());
  const loadingLatestRef = useRef<Map<number, Promise<void>>>(new Map());
  const pinRequestsRef = useRef<Map<number, object>>(new Map());
  const [onlineUsers, setOnlineUsers] = useState<PresenceUser[]>([]);
  const onlineUsersRef = useRef(onlineUsers);
  onlineUsersRef.current = onlineUsers;
  const [playlist, setPlaylist] = useState<PlaylistState>(INITIAL_PLAYLIST);
  const [playlistJoined, setPlaylistJoined] = useState(false);
  const [jellyfin, setJellyfin] = useState<JellyfinState>(INITIAL_JELLYFIN);
  const [jellyfinError, setJellyfinError] = useState<string | null>(null);

  const [wsStatus, setWsStatus] = useState<WsStatus>('disconnected');
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const clockOffsetRef = useRef(new ClockOffsetEstimator());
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
  const usernameRef = useRef<string | null>(null);
  /** Opens a channel from a mention notice (set once `selectTextChannel` exists, below). */
  const selectTextChannelRef = useRef<((channelId: number) => void) | null>(null);
  usernameRef.current = user?.username ?? null;

  const wsRef = useRef<WebSocket | null>(null);
  const activeVoiceRef = useRef<number | null>(null);
  const playlistJoinedRef = useRef(false);
  activeVoiceRef.current = activeVoiceChannelId;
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

  const loadMessages = useCallback((channelId: number): Promise<void> => {
    // Nothing of a NSFW channel is requested until its warning has been accepted.
    if (!canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId)) return Promise.resolve();
    const running = loadingLatestRef.current.get(channelId);
    if (running) return running;
    const userId = userIdRef.current;
    const valid = (): boolean => userId !== null && userIdRef.current === userId &&
      loadingLatestRef.current.get(channelId) === job &&
      canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId);
    const job: Promise<void> = api.getChannelMessages(channelId)
      .then((page) => {
        if (!valid()) return;
        const active = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
        const following = active !== null && followingLatestRef.current === active;
        setChatHistory((prev) => {
          if (channelId !== active && !prev.recent.includes(channelId)) return prev;
          const cached = prev.messages[channelId] ?? [];
          const keepsOlder = page.length > 0 && cached.some((m) => m.id < page[0]!.id);
          return limitChatHistory({
            ...prev,
            messages: { ...prev.messages, [channelId]: mergeHistory(cached, page) },
            history: { ...prev.history, [channelId]: {
              loaded: true,
              hasMore: keepsOlder ? (prev.history[channelId]?.hasMore ?? true) : page.length >= HISTORY_PAGE,
            } },
          }, active, following);
        });
        // Pin requests must not keep the history fetch locked after its page
        // arrived. A cold channel can be reopened even if its pins are slow.
        const token = {};
        pinRequestsRef.current.set(channelId, token);
        void api.getChannelPins(channelId).then((pins) => {
          if (userIdRef.current === userId && pinRequestsRef.current.get(channelId) === token &&
              canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId)) {
            setPinsByChannel((prev) => ({ ...prev, [channelId]: pins }));
          }
        }).catch(() => undefined).finally(() => {
          if (pinRequestsRef.current.get(channelId) === token) pinRequestsRef.current.delete(channelId);
        });
      })
      .catch((err: unknown) => {
        if (valid()) setAppError(err instanceof Error ? err.message : 'No se pudo cargar el historial del canal');
      })
      .finally(() => {
        if (loadingLatestRef.current.get(channelId) === job) loadingLatestRef.current.delete(channelId);
      });
    loadingLatestRef.current.set(channelId, job);
    return job;
  }, [setPinsByChannel]);

  /** Loads the page of history before the oldest loaded message; resolves with that page. */
  const loadOlderMessages = useCallback((channelId: number, before?: number): Promise<ChatMessage[]> => {
    const running = loadingOlderRef.current.get(channelId);
    if (running) return running;
    const oldest = before ?? messagesRef.current[channelId]?.[0]?.id;
    if (oldest === undefined) return Promise.resolve([]);
    if (!canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId)) return Promise.resolve([]);
    if (followingLatestRef.current === channelId) followingLatestRef.current = null;
    const userId = userIdRef.current;
    const valid = (): boolean => userId !== null && userIdRef.current === userId &&
      loadingOlderRef.current.get(channelId) === job &&
      canViewChannel(channelsRef.current, nsfwAcceptedRef.current, channelId);
    const job: Promise<ChatMessage[]> = api
      .getChannelMessages(channelId, oldest)
      .then((page) => {
        if (!valid()) return [];
        const active = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
        setChatHistory((prev) => {
          // Never revive a channel evicted while its page was in flight.
          const existing = prev.messages[channelId];
          if (!existing || (channelId !== active && !prev.recent.includes(channelId))) return prev;
          // A reconnect, eviction, or new history window may have moved this
          // frontier while the request was in flight. Avoid inserting a gap.
          if (existing[0]?.id !== oldest) return prev;
          const known = new Set(existing.map((m) => m.id));
          return limitChatHistory({
            ...prev,
            messages: page.length ? { ...prev.messages, [channelId]: [...page.filter((m) => !known.has(m.id)), ...existing] } : prev.messages,
            history: { ...prev.history, [channelId]: { loaded: true, hasMore: page.length >= HISTORY_PAGE } },
          }, active, false);
        });
        return page;
      })
      .catch((err: unknown) => {
        if (valid()) setAppError(err instanceof Error ? err.message : 'No se pudo cargar el historial anterior');
        return [] as ChatMessage[];
      })
      .finally(() => {
        if (loadingOlderRef.current.get(channelId) === job) loadingOlderRef.current.delete(channelId);
      });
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
            getAppWindowVisible();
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
    if (signedInId === null) {
      setChannels([]);
      setActiveChannelId(null);
      setActiveVoiceChannelId(null);
      setChatHistory(emptyChatHistoryCache());
      onlineUsersRef.current = [];
      setOnlineUsers([]);
      setPlaylist(INITIAL_PLAYLIST);
      setPlaylistJoined(false);
      setLastReadByChannel({});
      setReadStatesLoaded(false);
      setTypingByChannel({});
      setUnreadByChannel({});
      setNsfwAccepted(new Set());
      setNsfwAcksLoaded(false);
      previousPlaceRef.current = null;
      loadingLatestRef.current.clear();
      loadingOlderRef.current.clear();
      pinRequestsRef.current.clear();
      followingLatestRef.current = null;
      countedUnreadRef.current.clear();
      clearChatDrafts();
      return;
    }

    refreshChannels().catch((err) => {
      setAppError(err instanceof Error ? err.message : 'Error cargando canales');
    });
    void refreshReadStates();
    void refreshNsfwAcks();
  }, [signedInId, refreshChannels, refreshReadStates, refreshNsfwAcks]);

  // Visiting a channel makes it most recent; switching away releases its older pages.
  useEffect(() => {
    if (activeView !== 'chat' || followingLatestRef.current !== activeChannelId) followingLatestRef.current = null;
    applyHistoryLimit();
  }, [activeChannelId, activeView, applyHistoryLimit]);

  // Load message history when an uncached or stale channel becomes active. A cached channel that
  // is up to date asks for nothing: live updates reached its cache while it was not on screen.
  useEffect(() => {
    if (signedInId === null || activeView !== 'chat' || activeChannelId === null) return;
    if (!canViewChannel(channels, nsfwAccepted, activeChannelId)) return;
    const history = historyByChannel[activeChannelId];
    if (!history?.loaded || history.stale) {
      void loadMessages(activeChannelId);
    }
  }, [signedInId, activeView, activeChannelId, channels, nsfwAccepted, historyByChannel, loadMessages]);

  // WebSocket lifecycle with exponential backoff (stops on 4001 unauthorized)
  useEffect(() => {
    if (signedInId === null) {
      setWsStatus((prev) => (prev === 'unauthorized' ? 'unauthorized' : 'disconnected'));
      return;
    }

    let disposed = false;
    let attempt = 0;
    let reconnectTimer: number | undefined;
    // Set when an open connection drops, so the next successful open plays "señal recuperada".
    let dropped = false;
    let droppedAt = 0;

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
        // The socket only opens with a valid session: from here the diagnostic logs can be sent.
        installDiagLogging();
        diag('conexion', dropped ? 'ws_reconnected' : 'ws_connected', {
          attempts: attempt,
          offlineMs: droppedAt ? Date.now() - droppedAt : undefined,
        });
        droppedAt = 0;
        attempt = 0;
        opened = true;
        setWsStatus('connected');
        if (dropped) {
          dropped = false;
          feedback('reconnect');
          // Whatever happened while offline (new, edited, deleted messages) was not pushed to us:
          // re-read the channel on screen and let the others reload when opened again.
          const current = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
          loadingLatestRef.current.clear();
          loadingOlderRef.current.clear();
          pinRequestsRef.current.clear();
          setChatHistory((prev) => ({
            ...prev,
            history: Object.fromEntries(Object.entries(prev.history).map(([id, state]) => [id, { ...state, stale: true }])),
          }));
          if (current !== null) void loadMessages(current);
          void refreshReadStates();
        }
        if (activeVoiceRef.current !== null) {
          socket.send(JSON.stringify({ type: 'voice:join', channelId: activeVoiceRef.current }));
        }
        // Un socket nuevo empieza sin escuchar: si seguía unido a la playlist, se vuelve a decir.
        if (playlistJoinedRef.current) {
          socket.send(JSON.stringify({ type: 'playlist:listening', listening: true }));
        }
      };

      socket.onmessage = (event) => {
        try {
          const data = JSON.parse(String(event.data)) as Record<string, unknown>;
          const type = data.type;

          if (typeof data.serverNowMs === 'number') {
            const now = Date.now();
            const estimate = clockOffsetRef.current.add(data.serverNowMs - now, now);
            setServerClockOffsetMs((prev) => nextPublishedOffset(prev, estimate));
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
              getAppWindowVisible();
            if (msg.userId !== userIdRef.current && !looking && !countedUnreadRef.current.has(msg.id)) {
              countedUnreadRef.current.add(msg.id);
              if (countedUnreadRef.current.size > 500) {
                countedUnreadRef.current = new Set([...countedUnreadRef.current].slice(-200));
              }
              setUnreadByChannel((prev) => ({ ...prev, [msg.channelId]: (prev[msg.channelId] ?? 0) + 1 }));
              // Mentioning this user or everyone («@all», «@todos»… as the server decided) rings louder.
              const mentioned = data.mentionsEveryone === true || mentionsUser(msg.content, usernameRef.current);
              feedback(mentioned ? 'mention' : 'message');
              // Out of view (tray, minimized, other tab): a system notice, like the phone push.
              const me = userIdRef.current;
              if (me !== null) {
                maybeNotifyMention(
                  mentionKind(msg, { id: me, username: usernameRef.current ?? '' }, data.mentionsEveryone === true),
                  {
                    author: msg.username,
                    channelName: channelsRef.current.find((c) => c.id === msg.channelId)?.name ?? 'chat',
                    content: msg.content,
                    channelId: msg.channelId,
                    onOpen: (id) => selectTextChannelRef.current?.(id),
                  },
                );
              }
            }
            setTypingByChannel((prev) => {
              const list = prev[msg.channelId];
              if (!list?.some((t) => t.userId === msg.userId)) return prev;
              return { ...prev, [msg.channelId]: list.filter((t) => t.userId !== msg.userId) };
            });
            const active = activeViewRef.current === 'chat' ? activeChannelRef.current : null;
            const following = active !== null && followingLatestRef.current === active;
            setChatHistory((prev) => {
              // An unopened/evicted channel still receives its unread badge, but
              // its actual messages remain available from the server on demand.
              if (msg.channelId !== active && !prev.recent.includes(msg.channelId)) return prev;
              const existing = prev.messages[msg.channelId] ?? [];
              if (existing.some((m) => m.id === msg.id)) {
                return prev;
              }
              if (prev.history[msg.channelId]?.loaded && existing[0] && msg.id < existing[0].id) return prev;
              const next = [...existing, msg];
              if (existing.at(-1) && msg.id < existing.at(-1)!.id) next.sort((a, b) => a.id - b.id);
              return limitChatHistory({
                ...prev,
                messages: { ...prev.messages, [msg.channelId]: next },
              }, active, following);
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
              if (countedUnreadRef.current.size > 500) {
                countedUnreadRef.current = new Set([...countedUnreadRef.current].slice(-200));
              }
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
              // Lo que no nombra a esa persona se queda como estaba (mismas referencias), para que
              // un cambio de perfil no invalide todo el historial en memoria.
              const renameAll = (prev: Record<number, ChatMessage[]>) => {
                let next: Record<number, ChatMessage[]> | null = null;
                for (const [key, list] of Object.entries(prev)) {
                  let changed: ChatMessage[] | null = null;
                  list.forEach((m, i) => {
                    const renamed = rename(m);
                    if (renamed === m) return;
                    changed ??= list.slice();
                    changed[i] = renamed;
                  });
                  if (!changed) continue;
                  next ??= { ...prev };
                  next[Number(key)] = changed;
                }
                return next ?? prev;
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
            const next = normalizePresenceList(list);
            // The server rebroadcasts presence on many events: an identical list keeps the old one
            // (and repaints nothing).
            if (JSON.stringify(onlineUsersRef.current) !== JSON.stringify(next)) {
              onlineUsersRef.current = next;
              setOnlineUsers(next);
            }
          } else if (type === 'playlist:state' || type === 'playlist:patch') {
            // Incremental sync (state/playlistSync.ts): full state on join, patches afterwards.
            const step = receivePlaylistMessage(socket, data);
            if (step.kind === 'resync') socket.send(JSON.stringify({ type: 'playlist:sync' }));
            else if (step.kind === 'full') setPlaylist(normalizePlaylistState(data));
            else if (step.kind === 'patch') {
              setPlaylist((prev) =>
                applyPlaylistPatch(prev, step, (items) => normalizePlaylistState({ queue: items }).queue),
              );
            }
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
            if (data.playlistPatch === PLAYLIST_PATCH_VERSION) {
              socket.send(JSON.stringify({ type: 'playlist:caps', patch: PLAYLIST_PATCH_VERSION }));
            }
            // Whether this screen is on view decides if the server sends our mentions to the phone instead.
            socket.send(JSON.stringify({ type: 'client:visibility', visible: getAppWindowVisible() }));
            if (data.brand) setBrand(data.brand);
            if (data.mentionsEveryone) setMentionWords(data.mentionsEveryone);
            if (typeof data.nekoEnabled === 'boolean') {
              setNekoEnabled(data.nekoEnabled);
              if (!data.nekoEnabled) {
                setActiveView((current) => (current === 'neko' ? 'chat' : current));
              }
            }
          } else if (type === 'mentions:updated') {
            setMentionWords(data.everyone);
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
              for (const id of newlyNsfw) {
                loadingLatestRef.current.delete(id);
                loadingOlderRef.current.delete(id);
                pinRequestsRef.current.delete(id);
              }
              setNsfwAccepted((prev) => new Set([...prev].filter((id) => !newlyNsfw.includes(id))));
              setChatHistory((prev) => forgetChatChannels(prev, newlyNsfw));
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
              loadingLatestRef.current.delete(deletedId);
              loadingOlderRef.current.delete(deletedId);
              pinRequestsRef.current.delete(deletedId);
              setChatHistory((prev) => forgetChatChannels(prev, [deletedId]));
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
                  ? 'URL inválida: solo se aceptan enlaces https a sitios públicos'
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

        diag(
          'conexion',
          'ws_closed',
          { code: event.code, wasOpen: opened, attempt, online: typeof navigator !== 'undefined' ? navigator.onLine : undefined },
          opened ? 'warn' : 'info',
        );
        if (SESSION_CLOSE_CODES.has(event.code)) {
          // The server ended this session (expired, revoked or closed from another device).
          setWsStatus('unauthorized');
          setUser(null);
          // Our own logout closes this socket too (often before its HTTP reply): no message then.
          setAuthError(sessionCloseMessage(event.code, String(event.reason ?? ''), signingOutRef.current));
          return;
        }

        setWsStatus('disconnected');
        if (opened && !dropped) {
          dropped = true;
          droppedAt = Date.now();
          feedback('disconnect');
        }
        const delayMs = Math.min(10000, 1000 * 2 ** attempt);
        attempt += 1;
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, delayMs);
      };
    };

    connect();

    // Network back, page shown again or desktop awake: reconnect now instead of waiting the backoff.
    const reconnectNow = () => {
      if (disposed || reconnectTimer === undefined) return;
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      attempt = 0;
      connect();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') reconnectNow();
    };
    window.addEventListener('online', reconnectNow);
    document.addEventListener('visibilitychange', onVisible);
    const offPower = onDesktopPower((state) => {
      if (state === 'resume') reconnectNow();
    });

    return () => {
      disposed = true;
      window.removeEventListener('online', reconnectNow);
      document.removeEventListener('visibilitychange', onVisible);
      offPower();
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [signedInId, loadMessages, settleSend, failAllSends, refreshReadStates]);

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
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = undefined;
      const all = Object.values(typingStore.get()).flat();
      if (all.length === 0) return;
      const next = Math.min(...all.map((t) => t.until));
      timer = window.setTimeout(() => {
        const now = Date.now();
        typingStore.set((prev) => {
          const out: typeof prev = {};
          for (const [id, list] of Object.entries(prev)) {
            const alive = list.filter((t) => t.until > now);
            if (alive.length > 0) out[Number(id)] = alive;
          }
          return out;
        });
      }, Math.max(50, next - Date.now() + 20));
    };
    const unsubscribe = typingStore.subscribe(schedule);
    schedule();
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [typingStore]);

  /** Tells the others this user is writing in a channel (silently skipped while offline). */
  const sendTyping = useCallback((channelId: number) => {
    const socket = wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'chat:typing', channelId } satisfies ClientWsMessage));
    }
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    setAuthSubmitting(true);
    signingOutRef.current = false;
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
    signingOutRef.current = false;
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
    signingOutRef.current = true;
    try {
      await api.logout();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        signingOutRef.current = false;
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
      if (channelId !== null && getAppWindowVisible()) {
        clearUnread(channelId);
      }
    },
    [clearUnread],
  );

  // Tell the server when this tab / desktop window / phone app goes out of view (tray, minimized, background)
  // and back: while no screen of ours is on view, mentions and calls go to the phone as push notices.
  useEffect(() => {
    const report = () => {
      const socket = wsRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'client:visibility', visible: getAppWindowVisible() }));
    };
    return subscribeAppWindowVisibility(report);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisible = () => {
      const id = viewingChannelRef.current;
      if (getAppWindowVisible() && id !== null) clearUnread(id);
    };
    const unsubscribe = subscribeAppWindowVisibility(onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', onVisible);
    };
  }, [clearUnread]);

  const selectTextChannel = useCallback((channelId: number) => {
    const here = activeChannelRef.current;
    if (activeViewRef.current !== 'chat' || here !== channelId) {
      previousPlaceRef.current = { view: activeViewRef.current, channelId: here };
    }
    setActiveChannelId(channelId);
    setActiveView('chat');
  }, []);
  selectTextChannelRef.current = selectTextChannel;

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

  // «Escuchando»: el servidor sabe quién está unido a la reproducción. Sin conexión no se envía
  // nada ni se avisa (no es una acción del usuario que se pierda): al reconectar lo reenvía onopen.
  useEffect(() => {
    playlistJoinedRef.current = playlistJoined;
    const socket = wsRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      const payload: ClientWsMessage = { type: 'playlist:listening', listening: playlistJoined };
      socket.send(JSON.stringify(payload));
    }
  }, [playlistJoined]);

  const leavePlaylist = useCallback(() => {
    setPlaylistJoined(false);
  }, []);

  const notifyTrackEnded = useCallback(
    (itemId: string | number) => {
      sendWs({ type: 'playlist:ended', itemId });
    },
    [sendWs],
  );

  // Stable identities: App hands these to memoized panels.
  const clearJellyfinError = useCallback(() => setJellyfinError(null), []);
  const clearAppError = useCallback(() => setAppError(null), []);
  const clearPlaylistError = useCallback(() => setPlaylistError(null), []);
  const clearLogoutError = useCallback(() => setLogoutError(null), []);
  const updateProfile = useCallback(async (input: {
    username?: string;
    displayName?: string | null;
    avatarUrl?: string | null;
  }) => {
    const updated = await api.updateProfile(input);
    setUser(updated);
    return updated;
  }, []);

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
    setHistoryFollowingLatest,
    lastReadByChannel,
    readStatesLoaded,
    markChannelRead,
    typingStore,
    sendTyping,
    unreadByChannel,
    setViewingTextChannel,
    onlineUsers,
    playlist,
    playlistJoined,
    jellyfin,
    jellyfinError,
    clearJellyfinError,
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
    clearAppError,
    playlistError,
    clearPlaylistError,
    login,
    register,
    logout,
    logoutPending,
    logoutError,
    clearLogoutError,
    updateProfile,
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
