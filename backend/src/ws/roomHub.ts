import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { fetchMediaTitle, fileTitle } from '../mediaTitle.js';
import type { AppConfig } from '../config.js';
import { type DB, userNameSql } from '../db.js';
import { avatarCache } from '../avatar.js';
import { type AuthUser, extractToken, isSessionActive, resolveSession, visibleName } from '../auth.js';
import { hydrateMessages, listChannels, MSG_COLUMNS, type ChatMessage } from '../routes/channels.js';
import {
  getReactions,
  getReplyPreview,
  isValidEmoji,
  markChannelRead,
  MAX_DISTINCT_REACTIONS,
  MAX_PINS_PER_CHANNEL,
  MAX_REACTIONS_PER_USER,
  REACTION_COOLDOWN_MS,
} from '../chatExtras.js';
import { deleteAttachmentFile } from '../routes/files.js';
import { checkSharedMediaUrl, checkSharedMediaUrls, validateMediaUrl } from '../urls.js';
import { stickerExists } from '../routes/stickers.js';
import { MAX_ELEMENTS_PER_UPDATE, Whiteboard } from '../whiteboard.js';
import { getBrand } from '../brand.js';
import { getEveryoneWords, mentionsEveryone } from '../mentions.js';
import { NsfwGate } from '../nsfw.js';
import type { JellyfinItem } from '../jellyfin.js';
import { RingTone } from '../ringTone.js';
import { PushNotifier, mentionsName, pushExcerpt, type PushKind } from '../push.js';
import { JellyfinRoom, JellyfinRoomError, type JellyfinActor, type JellyfinState } from '../jellyfinRoom.js';

export type { JellyfinState };

export { validateMediaUrl };

export const WS_PATH = '/ws';
export const CLOSE_UNAUTHORIZED = 4001;
export const CLOSE_FORBIDDEN_ORIGIN = 4003;
/** The user already has WS_MAX_CONNECTIONS_PER_USER sockets open. */
export const CLOSE_TOO_MANY_CONNECTIONS = 4008;
/** The user signed out of this login session (POST /api/auth/logout): do not reconnect. */
export const CLOSE_SESSION_ENDED = 4002;

/**
 * Largest client frame accepted. `ws` closes the socket (code 1009) on anything bigger, which the
 * client sees as a disconnect — a 200-track `playlist:addMany` with long UTF-8 titles is ~30-170 KB,
 * so 16 KB used to drop the connection on imports. Keep in sync with WS_MAX_FRAME_BYTES in the frontend.
 */
export const MAX_PAYLOAD_BYTES = 256 * 1024;
/** «Llamar a todos» manda aviso de prioridad máxima a los móviles: como mucho uno por usuario cada 45 s. */
export const RING_PUSH_COOLDOWN_MS = 45_000;
const MAX_CHAT_LENGTH = 2000;
const MAX_TITLE_LENGTH = 200;
const MAX_QUEUE_LENGTH = 1000;
// Cada 10 s: un socket muerto (app cerrada sin despedirse) sale de la presencia en 10-20 s en vez de 30-60.
const HEARTBEAT_MS = 10_000;
/** How often the playing position of the Jellyfin cinema is written to SQLite. */
const JELLYFIN_SAVE_EVERY_MS = 5_000;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 40;
/** Whiteboard traffic (strokes + cursors) has its own, larger budget per connection. */
const WHITEBOARD_RATE_MAX_MESSAGES = 400;
/**
 * Slow clients. Above SOFT bytes pending on a socket, playlist updates for it are skipped (it gets
 * the whole current state once it drains below SOFT/2); above HARD the socket is dropped (the
 * client reconnects and starts again from the full state) so `ws` never piles up memory for it.
 */
export const WS_SOFT_BUFFER_BYTES = 512 * 1024;
export const WS_HARD_BUFFER_BYTES = 4 * 1024 * 1024;
const STALE_SWEEP_MS = 1_000;
/** Version of the incremental playlist protocol announced in `hello` (`playlist:caps`). */
export const PLAYLIST_PATCH_VERSION = 1;

/**
 * One change to the shared queue inside a `playlist:patch`. Applied in order, then the
 * message's `playback` fields replace the current ones. See docs/ARQUITECTURA.md.
 */
export type PlaylistOp =
  | { op: 'add'; items: PlaylistItem[] }
  | { op: 'remove'; id: number }
  | { op: 'move'; id: number; toIndex: number }
  | { op: 'order'; ids: number[] }
  | { op: 'update'; id: number; title?: string; addedBy?: string | null }
  | { op: 'clear' };

export interface PlaylistItem {
  id: number;
  url: string;
  title: string;
  addedBy: string | null;
  addedAt: number;
}

export interface PlaylistState {
  queue: PlaylistItem[];
  /** Index into `queue`, or -1 when the queue is empty. */
  currentIndex: number;
  isPlaying: boolean;
  /** Playback position (seconds) at `updatedAtMs`. */
  positionSec: number;
  /** Server clock when the state last changed; clients extrapolate from it. */
  updatedAtMs: number;
}

export interface PresenceUser {
  id: number;
  username: string;
  role: AuthUser['role'];
  avatarUrl: string | null;
  voiceChannelId: number | null;
  /** Unido a la reproducción de la playlist en alguna de sus pestañas. */
  playlistListening: boolean;
}

interface Client {
  ws: WebSocket;
  user: AuthUser;
  /** Login session the socket was opened with; closing that session closes the socket. */
  sessionId: string;
  voiceChannelId: number | null;
  /** Unido a la reproducción compartida de la playlist (solo estado vivo, no se guarda). */
  playlistListening: boolean;
  /** Understands `playlist:patch` (said so with `playlist:caps`); otherwise it gets full states. */
  playlistPatch: boolean;
  /**
   * La pantalla de este cliente está a la vista (`client:visibility`): pestaña visible, ventana de escritorio
   * ni oculta ni minimizada, app Android delante. Hasta que lo diga cuenta como no visible, así un cliente
   * viejo o una pestaña olvidada no se tragan los avisos del móvil.
   */
  visible: boolean;
  /** Missed playlist updates while its buffer was full: gets the full state once it drains. */
  playlistStale: boolean;
  alive: boolean;
  rateWindowStart: number;
  rateCount: number;
  /** True while the whiteboard panel is open: only these clients receive its traffic. */
  whiteboard: boolean;
  wbRateWindowStart: number;
  wbRateCount: number;
}

type ErrorCode =
  | 'BAD_REQUEST'
  | 'UNKNOWN_TYPE'
  | 'INVALID_URL'
  | 'INVALID_CHANNEL'
  | 'INVALID_MESSAGE'
  | 'INVALID_ACTION'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'QUEUE_FULL'
  | 'RATE_LIMITED'
  | 'COOLDOWN'
  | 'NSFW_NOT_ACCEPTED';

const ERROR_STATUS: Partial<Record<ErrorCode, number>> = { FORBIDDEN: 403, NOT_FOUND: 404, RATE_LIMITED: 429, COOLDOWN: 429 };

/** Fisher–Yates: unbiased in-place shuffle. */
export function shuffleInPlace<T>(list: T[], random: () => number = Math.random): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}

/** Client-generated id that lets a retried `chat:send` be recognised instead of duplicated. */
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** How many recent client ids are remembered per user (oldest forgotten first). */
const CLIENT_ID_MEMORY = 200;
/** "Escribiendo…" pings: at most one relayed per user every this many ms (clients send every ~3 s). */
const TYPING_MIN_INTERVAL_MS = 1500;

class HubError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface RoomHub {
  broadcast(message: unknown): void;
  broadcastChannels(): void;
  getPlaylistState(): PlaylistState;
  getPresence(): PresenceUser[];
  getJellyfinState(): JellyfinState;
  /** Starts a title in the Jellyfin activity for everyone (playing from 0) and broadcasts it. */
  selectJellyfin(item: JellyfinItem, username: string): void;
  /** Appends titles to the Jellyfin queue (starts the first one if nothing is on). Returns how many fit. */
  enqueueJellyfin(items: JellyfinItem[], actor: JellyfinActor): number;
  /** Closes every WebSocket opened with this login session (after logout). Returns how many. */
  closeSession(sessionId: string): number;
  /**
   * Closes every WebSocket of `userId` except those of `keepSessionId` (after a password change
   * revoked the other sessions). Returns how many.
   */
  closeUserSessions(userId: number, keepSessionId: string | null): number;
  /**
   * The user changed their profile: open sockets take the new name/avatar, everyone gets fresh
   * presence and a `user:updated` event so already rendered messages can be renamed in place.
   */
  updateUser(user: AuthUser): void;
  /**
   * La app Android se cerró en plena llamada sin colgar (`POST /api/voice/leave`): los sockets de esa sesión salen
   * de la voz y se avisa a todos. Devuelve los canales de voz donde el usuario sigue desde otra sesión, para no
   * echarlo de esas salas de LiveKit.
   */
  leaveVoiceSession(userId: number, sessionId: string): Set<number>;
  /** Voice channels this login session is in right now (to keep it in its calls when others are revoked). */
  voiceChannelsOfSession(sessionId: string): Set<number>;
  close(): Promise<void>;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** Extracts the id from "/api/stickers/<id>/image", or null. */
function stickerImageId(url: string): string | null {
  return /^\/api\/stickers\/([a-f0-9-]{8,64})\/image$/i.exec(url)?.[1] ?? null;
}

function isFiniteNonNegative(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

interface TitleQueue {
  kick(): void;
  close(): void;
}

/**
 * Resolves missing playlist item titles sequentially (concurrency 1) in the
 * background, spacing out real yt-dlp calls with `config.ytSearchGapMs`.
 */
function createPlaylistTitleQueue(
  playlist: PlaylistState,
  config: AppConfig,
  persistTitle: (id: number, title: string) => void,
  onUpdated: (id: number, title: string) => void,
): TitleQueue {
  const attemptedIds = new Set<number>();
  let closed = false;
  let running: Promise<void> | null = null;
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeGap: (() => void) | null = null;

  const isPlaceholder = (item: PlaylistItem) => item.title === item.url.slice(0, MAX_TITLE_LENGTH);
  const nextPending = () => playlist.queue.find((item) => !attemptedIds.has(item.id) && isPlaceholder(item));

  const waitGap = (ms: number) =>
    new Promise<void>((resolve) => {
      wakeGap = () => {
        gapTimer = null;
        wakeGap = null;
        resolve();
      };
      gapTimer = setTimeout(wakeGap, ms);
      gapTimer.unref?.();
    });

  async function loop(): Promise<void> {
    while (!closed) {
      const item = nextPending();
      if (!item) return;
      attemptedIds.add(item.id);

      const url = validateMediaUrl(item.url);
      if (!url) continue;

      const placeholder = item.url.slice(0, MAX_TITLE_LENGTH);
      const usedYtDlp = fileTitle(url) === null;
      let found: string | null = null;
      try {
        found = await fetchMediaTitle(config, url);
      } catch {
        found = null;
      }
      if (closed) return;

      const nextTitle = found?.trim().slice(0, MAX_TITLE_LENGTH);
      if (nextTitle) {
        const current = playlist.queue.find((q) => q.id === item.id);
        if (current && current.title === placeholder) {
          current.title = nextTitle;
          try {
            persistTitle(item.id, nextTitle);
          } catch {
            return; // database closed (shutting down)
          }
          onUpdated(item.id, nextTitle);
        }
      }

      if (usedYtDlp && config.ytSearchGapMs > 0 && !closed && nextPending()) {
        await waitGap(config.ytSearchGapMs);
      }
    }
  }

  const kick = () => {
    if (closed || running) return;
    running = loop()
      .catch(() => undefined)
      .finally(() => {
        running = null;
        if (!closed && nextPending()) kick();
      });
  };

  const close = () => {
    closed = true;
    if (gapTimer) {
      clearTimeout(gapTimer);
      wakeGap?.();
    }
  };

  return { kick, close };
}

/**
 * Real-time hub on `/ws`: presence, text chat broadcast and an authoritative,
 * latency-compensated playlist state machine shared by every client.
 */
export function attachWebSocketHub(
  server: FastifyInstance,
  db: DB,
  config: AppConfig,
  board: Whiteboard = new Whiteboard(db, config),
  ring: RingTone = new RingTone(config, server.log),
  push: PushNotifier = new PushNotifier(db, config, server.log),
): RoomHub {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  const clients = new Set<Client>();
  /** userId → (clientId → message id) of recent chat sends, so a retry is acked, not re-inserted. */
  const recentClientIds = new Map<number, Map<string, { id: number; channelId: number }>>();
  /** userId → last relayed `chat:typing` time. */
  const lastTypingAt = new Map<number, number>();

  // ---- prepared statements -------------------------------------------------
  const avatars = avatarCache(db);
  const avatarOfUser = (id: number) => avatars.ref(id);
  const getChannel = db.prepare('SELECT id, name, type FROM channels WHERE id = ?');
  const nsfw = new NsfwGate(db);

  // ---- avisos push (app Android, ver push.ts) -------------------------------
  const allUsersForPush = db.prepare('SELECT id, username, display_name AS displayName FROM users');
  /** Mirando la app: algún cliente conectado de ese usuario dijo que su pantalla está a la vista. */
  const isWatching = (userId: number) => {
    for (const c of clients) if (c.user.id === userId && c.visible) return true;
    return false;
  };
  /** Último aviso push de «llamar a todos» por usuario: como mucho uno cada RING_PUSH_COOLDOWN_MS. */
  const lastRingPushAt = new Map<number, number>();
  const PUSH_TITLES: Record<Exclude<PushKind, 'ring'>, (author: string, channel: string) => string> = {
    mention: (a, c) => `${a} te mencionó en #${c}`,
    reply: (a, c) => `${a} te respondió en #${c}`,
    everyone: (a, c) => `${a} avisó a todos en #${c}`,
  };
  /** Menciones (`@nombre`), respuestas y `@todos` de un mensaje nuevo → aviso a quien no esté mirando la app. */
  const pushChatMessage = (
    author: AuthUser,
    channel: { id: number; name: string },
    content: string,
    attachmentUrl: string | null,
    replyAuthorId: number | null,
    everyone: boolean,
  ) => {
    if (!push.enabled) return;
    const audience = nsfw.audience(channel.id);
    const canRead = (userId: number) => userId !== author.id && (audience === null || audience.has(userId));
    const users = allUsersForPush.all() as Array<{ id: number; username: string; displayName: string | null }>;
    const kindOf = new Map<number, Exclude<PushKind, 'ring'>>();
    for (const u of users) {
      if (canRead(u.id) && (mentionsName(content, u.username) || mentionsName(content, u.displayName))) kindOf.set(u.id, 'mention');
    }
    if (replyAuthorId !== null && canRead(replyAuthorId) && !kindOf.has(replyAuthorId)) kindOf.set(replyAuthorId, 'reply');
    if (everyone) for (const u of users) if (canRead(u.id) && !kindOf.has(u.id)) kindOf.set(u.id, 'everyone');
    if (kindOf.size === 0) return;
    // En un canal NSFW el texto no sale a la pantalla de bloqueo.
    const body = audience !== null ? 'Mensaje en un canal NSFW' : pushExcerpt(content, attachmentUrl);
    for (const kind of ['mention', 'reply', 'everyone'] as const) {
      const ids = [...kindOf].filter(([, k]) => k === kind).map(([id]) => id);
      if (ids.length === 0) continue;
      const message = { kind, title: PUSH_TITLES[kind](visibleName(author), channel.name), body, channelId: channel.id };
      void push.notify(ids, message, isWatching);
    }
  };
  /** NSFW text channels: nothing of their content reaches a user who has not accepted the warning. */
  const assertCanView = (client: Client, channelId: number, extra: Record<string, unknown> = {}) => {
    if (!nsfw.canView(client.user.id, channelId)) {
      throw new HubError('NSFW_NOT_ACCEPTED', 'Confirm the NSFW warning first', extra);
    }
  };
  const insertMessage = db.prepare(
    'INSERT INTO messages (channel_id, user_id, content, attachment_url, created_at, reply_to) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const getMessage = db.prepare(
    'SELECT id, channel_id AS channelId, user_id AS userId, attachment_url AS attachmentUrl FROM messages WHERE id = ?',
  );
  const deleteMessage = db.prepare('DELETE FROM messages WHERE id = ?');
  const getFullMessage = db.prepare(
    `SELECT ${MSG_COLUMNS} FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?`,
  );
  const getMessageMeta = db.prepare(
    'SELECT id, channel_id AS channelId, user_id AS userId, content, attachment_url AS attachmentUrl, pinned_at AS pinnedAt FROM messages WHERE id = ?',
  );
  type MessageMeta = {
    id: number;
    channelId: number;
    userId: number;
    content: string;
    attachmentUrl: string | null;
    pinnedAt: number | null;
  };
  const loadMessageMeta = (id: unknown): MessageMeta => {
    const row = Number.isInteger(id) ? (getMessageMeta.get(id) as MessageMeta | undefined) : undefined;
    if (!row) throw new HubError('NOT_FOUND', 'Message not found');
    return row;
  };
  const updateContent = db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?');
  const setPinned = db.prepare('UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?');
  const countPins = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL');
  const lastPin = db.prepare('SELECT MAX(pinned_at) AS at FROM messages WHERE channel_id = ? AND pinned_at IS NOT NULL');
  const findReaction = db.prepare('SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND reaction_key = ?');
  const countUserReactions = db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ? AND user_id = ?');
  const reactionKeyExists = db.prepare('SELECT 1 FROM message_reactions WHERE message_id = ? AND reaction_key = ? LIMIT 1');
  const countDistinctReactions = db.prepare(
    'SELECT COUNT(DISTINCT reaction_key) AS n FROM message_reactions WHERE message_id = ?',
  );
  const insertReaction = db.prepare(
    'INSERT INTO message_reactions (message_id, user_id, reaction_key, sticker_id, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const deleteReaction = db.prepare(
    'DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND reaction_key = ?',
  );
  const lastChatReactAt = new Map<number, number>();
  const loadQueue = db.prepare(`
    SELECT p.id, p.url, p.title, ${userNameSql('u')} AS addedBy, p.created_at AS addedAt
    FROM playlist_items p LEFT JOIN users u ON u.id = p.added_by
    ORDER BY p.position, p.id
  `);
  const nextQueuePosition = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM playlist_items');
  const insertItem = db.prepare('INSERT INTO playlist_items (url, title, added_by, position, created_at) VALUES (?, ?, ?, ?, ?)');
  const updateItemTitle = db.prepare('UPDATE playlist_items SET title = ? WHERE id = ?');
  const getItemOwner = db.prepare('SELECT added_by AS addedBy FROM playlist_items WHERE id = ?');
  const deleteItem = db.prepare('DELETE FROM playlist_items WHERE id = ?');
  const clearItems = db.prepare('DELETE FROM playlist_items');
  const setItemPosition = db.prepare('UPDATE playlist_items SET position = ? WHERE id = ?');
  const persistOrder = db.transaction((ids: number[]) => {
    ids.forEach((id, position) => setItemPosition.run(position, id));
  });

  const getStickerForReaction = db.prepare(
    'SELECT id, animated, sound_file IS NOT NULL AS hasSound, sound_ms AS soundMs FROM stickers WHERE id = ?',
  );
  /** Last sticker reaction per user id: the cooldown is per person, not per connection. */
  const lastReactionAt = new Map<number, number>();
  let reactionSeq = 0;

  // ---- playlist state ------------------------------------------------------
  const initialQueue = loadQueue.all() as PlaylistItem[];
  const playlist: PlaylistState = {
    queue: initialQueue,
    currentIndex: initialQueue.length > 0 ? 0 : -1,
    isPlaying: false,
    positionSec: 0,
    updatedAtMs: Date.now(),
  };

  const currentPosition = (now: number) =>
    playlist.isPlaying ? playlist.positionSec + (now - playlist.updatedAtMs) / 1000 : playlist.positionSec;

  const setPlayback = (patch: Partial<Pick<PlaylistState, 'currentIndex' | 'isPlaying' | 'positionSec'>>) => {
    const now = Date.now();
    if (patch.positionSec === undefined) patch.positionSec = currentPosition(now);
    Object.assign(playlist, patch, { updatedAtMs: now });
    if (playlist.currentIndex < 0 || playlist.queue.length === 0) {
      playlist.currentIndex = playlist.queue.length > 0 ? 0 : -1;
      if (playlist.queue.length === 0) {
        playlist.isPlaying = false;
        playlist.positionSec = 0;
      }
    }
  };

  const selectTrack = (index: number) => {
    if (index >= playlist.queue.length && playlist.queue.length > 0) {
      // Past the end of the queue: loop back to the first track and keep playing.
      setPlayback({ currentIndex: 0, positionSec: 0 });
      return;
    }
    if (index < 0 || index >= playlist.queue.length) {
      setPlayback({ isPlaying: false, positionSec: 0, currentIndex: Math.max(0, Math.min(index, playlist.queue.length - 1)) });
      return;
    }
    setPlayback({ currentIndex: index, positionSec: 0 });
  };

  // ---- jellyfin state ------------------------------------------------------
  const cinema = new JellyfinRoom();
  const jellyfin = cinema.state;
  // The cinema survives restarts: title, queue and position are saved in app_settings and come
  // back paused (see JellyfinRoom.restore).
  const loadCinema = db.prepare("SELECT value FROM app_settings WHERE key = 'jellyfin_state'");
  const saveCinemaStmt = db.prepare(
    "INSERT INTO app_settings (key, value, updated_at) VALUES ('jellyfin_state', ?, ?) " +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );
  try {
    const row = loadCinema.get() as { value: string } | undefined;
    if (row) cinema.restore(JSON.parse(row.value));
  } catch (err) {
    server.log.warn({ err }, 'could not restore the saved Jellyfin state');
  }
  const saveCinema = () => {
    try {
      saveCinemaStmt.run(JSON.stringify(cinema.snapshot()), Date.now());
    } catch (err) {
      server.log.warn({ err }, 'could not save the Jellyfin state');
    }
  };
  /** While a title plays, the position is saved every few seconds (changes save right away). */
  const cinemaSaver = setInterval(() => {
    if (jellyfin.isPlaying) saveCinema();
  }, JELLYFIN_SAVE_EVERY_MS);
  cinemaSaver.unref();
  const actorOf = (client: Client): JellyfinActor => ({
    id: client.user.id,
    username: client.user.username,
    isAdmin: client.user.role === 'admin',
  });
  /** Runs a JellyfinRoom change, maps its errors to hub errors and broadcasts the new state. */
  const cinemaDo = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof JellyfinRoomError) throw new HubError(err.code, err.message);
      throw err;
    }
    broadcastJellyfin();
  };
  const queueIdOf = (msg: Record<string, unknown>) => {
    if (!Number.isInteger(msg.queueId)) throw new HubError('INVALID_ACTION', 'queueId must be an integer');
    return msg.queueId as number;
  };

  // ---- messaging helpers ---------------------------------------------------
  /** Drops a socket that is hopelessly behind (see WS_HARD_BUFFER_BYTES). True if dropped. */
  const dropIfTooSlow = (client: Client): boolean => {
    if (client.ws.bufferedAmount <= WS_HARD_BUFFER_BYTES) return false;
    server.log.warn({ user: client.user.username, buffered: client.ws.bufferedAmount }, 'ws client too slow, dropping it');
    client.ws.terminate();
    return true;
  };

  /** Sends unless the socket is closed or hopelessly behind (then it is dropped). */
  const sendRaw = (client: Client, data: string): boolean => {
    if (client.ws.readyState !== WebSocket.OPEN || dropIfTooSlow(client)) return false;
    client.ws.send(data);
    return true;
  };

  const send = (client: Client, message: unknown) => {
    sendRaw(client, JSON.stringify(message));
  };

  const broadcast = (message: unknown) => {
    const data = JSON.stringify(message);
    for (const c of clients) sendRaw(c, data);
  };

  /**
   * Sends a text channel's event to everyone allowed to see it. In a NSFW channel the users who
   * have not accepted its warning get `redacted` instead (no content), or nothing.
   */
  const broadcastToChannel = (channelId: number, message: unknown, redacted?: unknown) => {
    const audience = nsfw.audience(channelId);
    if (!audience) return broadcast(message);
    const data = JSON.stringify(message);
    const other = redacted === undefined ? null : JSON.stringify(redacted);
    for (const c of clients) {
      if (audience.has(c.user.id)) sendRaw(c, data);
      else if (other) sendRaw(c, other);
    }
  };

  // ---- playlist sync ----------------------------------------------------------
  // Every change bumps `playlistRev`. Clients that sent `playlist:caps` get `playlist:patch`
  // (the ops plus the playback fields, a few hundred bytes) instead of the whole queue (up to
  // ~300 KB with 1000 tracks); they get the full `playlist:state` on connect, after a gap
  // (`playlist:sync`) and after skipping updates while slow. Older clients keep getting
  // `playlist:state` on every change, as before.
  let playlistRev = 0;
  const playlistMessage = () => ({ type: 'playlist:state', state: playlist, rev: playlistRev, serverNowMs: Date.now() });
  const playbackFields = () => ({
    currentIndex: playlist.currentIndex,
    isPlaying: playlist.isPlaying,
    positionSec: playlist.positionSec,
    updatedAtMs: playlist.updatedAtMs,
  });
  const staleClients = new Set<Client>();
  const sendPlaylistState = (client: Client) => {
    client.playlistStale = false;
    staleClients.delete(client);
    send(client, playlistMessage());
  };
  /** Announces a playlist change (already applied to `playlist`) to every client. */
  const broadcastPlaylist = (ops: PlaylistOp[] = []) => {
    playlistRev++;
    let full: string | null = null;
    let patch: string | null = null;
    for (const c of clients) {
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (c.playlistStale) continue; // gets the full state when it drains
      if (c.ws.bufferedAmount > WS_SOFT_BUFFER_BYTES) {
        // Intermediate states are worthless to a slow client: skip them, send the latest later.
        c.playlistStale = true;
        staleClients.add(c);
        continue;
      }
      if (c.playlistPatch) {
        patch ??= JSON.stringify({ type: 'playlist:patch', rev: playlistRev, ops, playback: playbackFields(), serverNowMs: Date.now() });
        sendRaw(c, patch);
      } else {
        full ??= JSON.stringify(playlistMessage());
        sendRaw(c, full);
      }
    }
  };
  const staleSweep = setInterval(() => {
    for (const c of staleClients) {
      if (c.ws.readyState !== WebSocket.OPEN || dropIfTooSlow(c)) staleClients.delete(c);
      else if (c.ws.bufferedAmount <= WS_SOFT_BUFFER_BYTES / 2) sendPlaylistState(c);
    }
  }, STALE_SWEEP_MS);
  staleSweep.unref();
  const jellyfinMessage = () => ({ type: 'jellyfin:state', state: jellyfin, serverNowMs: Date.now() });
  const broadcastJellyfin = () => {
    saveCinema();
    broadcast(jellyfinMessage());
  };
  const titleQueue = createPlaylistTitleQueue(
    playlist,
    config,
    (id, title) => {
      updateItemTitle.run(title, id);
    },
    (id, title) => broadcastPlaylist([{ op: 'update', id, title }]),
  );
  wss.on('close', () => titleQueue.close());
  queueMicrotask(() => titleQueue.kick());

  const getPresence = (): PresenceUser[] => {
    const byUser = new Map<number, PresenceUser>();
    for (const c of clients) {
      const existing = byUser.get(c.user.id);
      if (existing) {
        existing.voiceChannelId ??= c.voiceChannelId;
        existing.playlistListening ||= c.playlistListening;
      } else {
        byUser.set(c.user.id, {
          id: c.user.id,
          username: visibleName(c.user),
          role: c.user.role,
          avatarUrl: avatarOfUser(c.user.id),
          voiceChannelId: c.voiceChannelId,
          playlistListening: c.playlistListening,
        });
      }
    }
    return [...byUser.values()].sort((a, b) => a.username.localeCompare(b.username));
  };
  const broadcastPresence = () => broadcast({ type: 'presence:state', users: getPresence() });

  /** Sends to every client with the whiteboard open, except `exclude`. */
  const sendToWhiteboard = (message: unknown, exclude?: Client) => {
    const data = JSON.stringify(message);
    for (const c of clients) {
      if (c.whiteboard && c !== exclude && c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
    }
  };
  /** Who has the board open (deduplicated by user), so viewers can drop stale cursors. */
  const broadcastWhiteboardPeers = () => {
    const users = new Map<number, { id: number; username: string; avatarUrl: string | null }>();
    for (const c of clients) {
      if (c.whiteboard && !users.has(c.user.id)) {
        users.set(c.user.id, { id: c.user.id, username: visibleName(c.user), avatarUrl: avatarOfUser(c.user.id) });
      }
    }
    sendToWhiteboard({ type: 'whiteboard:peers', users: [...users.values()] });
  };

  const sendError = (
    client: Client,
    code: ErrorCode,
    message: string,
    requestType?: string,
    extra: Record<string, unknown> = {},
  ) => {
    send(client, {
      type: 'error',
      code,
      status: ERROR_STATUS[code] ?? 400,
      message,
      ...(requestType ? { requestType } : {}),
      ...extra,
    });
  };

  // ---- message handlers ----------------------------------------------------
  const handlers: Record<string, (client: Client, msg: Record<string, unknown>) => void | Promise<void>> = {
    ping: (client) => send(client, { type: 'pong', serverNowMs: Date.now() }),

    'chat:send': (client, msg) => {
      // Optional idempotency key: errors echo it and the sender gets it back with its message.
      const clientId = typeof msg.clientId === 'string' && CLIENT_ID_RE.test(msg.clientId) ? msg.clientId : null;
      const ack = clientId ? { clientId } : {};
      const seen = clientId ? recentClientIds.get(client.user.id)?.get(clientId) : undefined;
      if (clientId && seen) {
        // Retry of a message already stored (the first ack was lost): confirm, don't duplicate.
        send(client, { type: 'chat:ack', clientId, messageId: seen.id, channelId: seen.channelId });
        return;
      }
      const channelId = msg.channelId;
      const channel = Number.isInteger(channelId)
        ? (getChannel.get(channelId) as { id: number; name: string; type: string } | undefined)
        : undefined;
      if (!channel || channel.type !== 'text') throw new HubError('INVALID_CHANNEL', 'Unknown text channel', ack);
      assertCanView(client, channel.id, ack);
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      const rawAttachment = typeof msg.attachmentUrl === 'string' ? msg.attachmentUrl.trim() : '';
      const attachmentUrl = rawAttachment
        ? /^\/api\/(?:uploads|files)\/[a-f0-9-]{8,64}$/i.test(rawAttachment)
          ? rawAttachment
          : stickerImageId(rawAttachment) && stickerExists(db, stickerImageId(rawAttachment)!)
            ? rawAttachment
            : null
        : null;
      if (rawAttachment && !attachmentUrl) {
        throw new HubError('INVALID_MESSAGE', 'Invalid attachment URL', ack);
      }
      if ((!content && !attachmentUrl) || content.length > MAX_CHAT_LENGTH) {
        throw new HubError('INVALID_MESSAGE', `Message must be 1-${MAX_CHAT_LENGTH} characters`, ack);
      }
      let replyTo: number | null = null;
      let replyAuthorId: number | null = null;
      if (msg.replyTo !== undefined && msg.replyTo !== null) {
        const original = Number.isInteger(msg.replyTo) ? (getMessageMeta.get(msg.replyTo) as MessageMeta | undefined) : undefined;
        if (!original || original.channelId !== channel.id) {
          throw new HubError('INVALID_MESSAGE', 'The message you are replying to does not exist', ack);
        }
        replyTo = original.id;
        replyAuthorId = original.userId;
      }
      const createdAt = Date.now();
      const id = Number(
        insertMessage.run(channel.id, client.user.id, content, attachmentUrl, createdAt, replyTo).lastInsertRowid,
      );
      const message: ChatMessage = {
        id,
        channelId: channel.id,
        userId: client.user.id,
        username: visibleName(client.user),
        avatarUrl: avatarOfUser(client.user.id),
        content,
        attachmentUrl,
        createdAt,
        replyToId: replyTo,
        reply: getReplyPreview(db, replyTo),
        reactions: [],
      };
      if (clientId) {
        let mine = recentClientIds.get(client.user.id);
        if (!mine) recentClientIds.set(client.user.id, (mine = new Map()));
        mine.set(clientId, { id, channelId: channel.id });
        if (mine.size > CLIENT_ID_MEMORY) mine.delete(mine.keys().next().value!);
      }
      // Writing in a channel means having read it up to your own message.
      markChannelRead(db, client.user.id, channel.id, id);
      lastTypingAt.delete(client.user.id);
      const everyone = mentionsEveryone(content, getEveryoneWords(db));
      // Others who have not accepted a NSFW channel only learn that there is something new (unread badge).
      broadcastToChannel(
        channel.id,
        // Tells the readers it mentions everyone (with the words accepted now): they are notified.
        { type: 'chat:message', message, mentionsEveryone: everyone, ...ack },
        { type: 'chat:activity', channelId: channel.id, messageId: id, userId: client.user.id },
      );
      pushChatMessage(client.user, channel, content, attachmentUrl, replyAuthorId, everyone);
    },

    // Ephemeral "X está escribiendo…": relayed to everyone else, never stored.
    'chat:typing': (client, msg) => {
      const channelId = msg.channelId;
      const channel = Number.isInteger(channelId)
        ? (getChannel.get(channelId) as { id: number; type: string } | undefined)
        : undefined;
      if (!channel || channel.type !== 'text' || !nsfw.canView(client.user.id, channel.id)) return;
      const now = Date.now();
      if (now - (lastTypingAt.get(client.user.id) ?? 0) < TYPING_MIN_INTERVAL_MS) return;
      lastTypingAt.set(client.user.id, now);
      const data = JSON.stringify({
        type: 'chat:typing',
        channelId: channel.id,
        userId: client.user.id,
        username: client.user.username,
      });
      const audience = nsfw.audience(channel.id);
      for (const c of clients) {
        if (audience && !audience.has(c.user.id)) continue;
        if (c.user.id !== client.user.id && c.ws.readyState === WebSocket.OPEN) c.ws.send(data);
      }
    },

    'chat:delete': (client, msg) => {
      const messageId = msg.messageId;
      const row = Number.isInteger(messageId)
        ? (getMessage.get(messageId) as
            | { id: number; channelId: number; userId: number; attachmentUrl: string | null }
            | undefined)
        : undefined;
      if (!row) throw new HubError('NOT_FOUND', 'Message not found');
      if (row.userId !== client.user.id && client.user.role !== 'admin') {
        throw new HubError('FORBIDDEN', 'You can only delete your own messages');
      }
      deleteMessage.run(row.id);
      deleteAttachmentFile(db, config, row.attachmentUrl);
      broadcast({ type: 'chat:deleted', channelId: row.channelId, messageId: row.id });
    },

    'chat:edit': (client, msg) => {
      const row = loadMessageMeta(msg.messageId);
      if (row.userId !== client.user.id) throw new HubError('FORBIDDEN', 'You can only edit your own messages');
      assertCanView(client, row.channelId);
      if (row.attachmentUrl) throw new HubError('INVALID_MESSAGE', 'Only text messages can be edited');
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (!content || content.length > MAX_CHAT_LENGTH) {
        throw new HubError('INVALID_MESSAGE', `Message must be 1-${MAX_CHAT_LENGTH} characters`);
      }
      if (content === row.content) return;
      const editedAt = Date.now();
      updateContent.run(content, editedAt, row.id);
      broadcastToChannel(row.channelId, { type: 'chat:edited', channelId: row.channelId, messageId: row.id, content, editedAt });
    },

    /** Toggles the sender's reaction (emoji or existing sticker) on a message. */
    'chat:react': (client, msg) => {
      const row = loadMessageMeta(msg.messageId);
      assertCanView(client, row.channelId);
      let key: string;
      let stickerId: string | null = null;
      if (typeof msg.stickerId === 'string') {
        if (!stickerExists(db, msg.stickerId)) throw new HubError('NOT_FOUND', 'Sticker not found');
        stickerId = msg.stickerId;
        key = `sticker:${stickerId}`;
      } else if (isValidEmoji(msg.emoji)) {
        key = msg.emoji;
      } else {
        throw new HubError('INVALID_ACTION', 'Reaction must be an emoji or a sticker');
      }
      const now = Date.now();
      const last = lastChatReactAt.get(client.user.id);
      if (last !== undefined && now - last < REACTION_COOLDOWN_MS) {
        throw new HubError('COOLDOWN', 'Reacting too fast', { retryAfterMs: REACTION_COOLDOWN_MS - (now - last) });
      }
      lastChatReactAt.set(client.user.id, now);
      if (lastChatReactAt.size > 500) {
        for (const [uid, at] of lastChatReactAt) if (now - at >= REACTION_COOLDOWN_MS) lastChatReactAt.delete(uid);
      }

      if (findReaction.get(row.id, client.user.id, key)) {
        deleteReaction.run(row.id, client.user.id, key);
      } else {
        if ((countUserReactions.get(row.id, client.user.id) as { n: number }).n >= MAX_REACTIONS_PER_USER) {
          throw new HubError('INVALID_ACTION', `You can add up to ${MAX_REACTIONS_PER_USER} reactions per message`);
        }
        if (
          !reactionKeyExists.get(row.id, key) &&
          (countDistinctReactions.get(row.id) as { n: number }).n >= MAX_DISTINCT_REACTIONS
        ) {
          throw new HubError('INVALID_ACTION', `A message can have up to ${MAX_DISTINCT_REACTIONS} different reactions`);
        }
        insertReaction.run(row.id, client.user.id, key, stickerId, now);
      }
      broadcastToChannel(row.channelId, {
        type: 'chat:reactions',
        channelId: row.channelId,
        messageId: row.id,
        reactions: getReactions(db, [row.id]).get(row.id) ?? [],
      });
    },

    'chat:pin': (client, msg) => {
      const row = loadMessageMeta(msg.messageId);
      assertCanView(client, row.channelId);
      if (row.userId !== client.user.id && client.user.role !== 'admin') {
        throw new HubError('FORBIDDEN', 'Only the author or an admin can pin this message');
      }
      const pinned = msg.pinned !== false;
      if (pinned === (row.pinnedAt !== null)) return;
      if (pinned) {
        if ((countPins.get(row.channelId) as { n: number }).n >= MAX_PINS_PER_CHANNEL) {
          throw new HubError('INVALID_ACTION', `A channel can have up to ${MAX_PINS_PER_CHANNEL} pinned messages`);
        }
        // Estrictamente creciente por canal: dos fijados en el mismo milisegundo conservan su orden.
        const previous = (lastPin.get(row.channelId) as { at: number | null }).at ?? 0;
        setPinned.run(Math.max(Date.now(), previous + 1), client.user.id, row.id);
      } else {
        setPinned.run(null, null, row.id);
      }
      const message = hydrateMessages(db, [getFullMessage.get(row.id) as never])[0]!;
      broadcastToChannel(row.channelId, { type: 'chat:pinned', channelId: row.channelId, messageId: row.id, pinned, message });
    },

    'voice:join': (client, msg) => {
      const channelId = msg.channelId;
      const channel = Number.isInteger(channelId)
        ? (getChannel.get(channelId) as { id: number; type: string } | undefined)
        : undefined;
      if (!channel || channel.type !== 'voice') throw new HubError('INVALID_CHANNEL', 'Unknown voice channel');
      client.voiceChannelId = channel.id;
      broadcastPresence();
    },

    'voice:leave': (client) => {
      client.voiceChannelId = null;
      broadcastPresence();
    },

    /** Quien se une o se desconecta de la reproducción de la playlist (para «Escuchando»). */
    'playlist:listening': (client, msg) => {
      if (typeof msg.listening !== 'boolean') throw new HubError('BAD_REQUEST', 'listening must be a boolean');
      if (client.playlistListening === msg.listening) return;
      client.playlistListening = msg.listening;
      broadcastPresence();
    },

    /**
     * Sticker reaction shown over the stream / voice room of everybody in the sender's voice
     * channel. Validated here: the sticker must exist, the sender must be in a voice channel
     * and the per-user cooldown is enforced by the server clock.
     */
    'sticker:react': (client, msg) => {
      // The playlist, the Neko browser and the Jellyfin cinema are shared by everyone (one of each per server), so
      // their reactions need no call and reach every connected client. Anything else (the call,
      // a screen share) stays inside the reacting user's voice channel.
      const sharedSpace = msg.streamId === 'playlist' || msg.streamId === 'neko' || msg.streamId === 'cine';
      if (!sharedSpace && client.voiceChannelId === null) {
        throw new HubError('INVALID_ACTION', 'Join a voice channel to react with stickers');
      }
      const stickerId = typeof msg.stickerId === 'string' && /^[a-f0-9-]{8,64}$/i.test(msg.stickerId) ? msg.stickerId : null;
      const sticker = stickerId
        ? (getStickerForReaction.get(stickerId) as { id: string; animated: number; hasSound: number; soundMs: number | null } | undefined)
        : undefined;
      if (!sticker) throw new HubError('NOT_FOUND', 'Sticker not found');
      // Optional id of the stream the sticker is shown over (`<identity>:<source>`); anything
      // malformed is dropped so the reaction falls back to the whole room.
      const streamId =
        typeof msg.streamId === 'string' && /^[\w:.-]{1,100}$/.test(msg.streamId) ? msg.streamId : null;

      const now = Date.now();
      const last = lastReactionAt.get(client.user.id);
      const cooldown = config.stickerReactionCooldownMs;
      if (last !== undefined && now - last < cooldown) {
        const retryAfterMs = cooldown - (now - last);
        throw new HubError('COOLDOWN', `Wait ${Math.ceil(retryAfterMs / 1000)} s before reacting again`, { retryAfterMs });
      }
      lastReactionAt.set(client.user.id, now);
      if (lastReactionAt.size > 500) {
        for (const [uid, at] of lastReactionAt) if (now - at >= cooldown) lastReactionAt.delete(uid);
      }

      const payload = {
        type: 'sticker:reaction',
        reactionId: `${now}-${++reactionSeq}`,
        voiceChannelId: client.voiceChannelId,
        userId: client.user.id,
        username: visibleName(client.user),
        stickerId: sticker.id,
        streamId,
        animated: sticker.animated === 1,
        hasSound: sticker.hasSound === 1,
        soundMs: sticker.soundMs,
        sentAtMs: now,
      };
      for (const peer of clients) {
        if (sharedSpace || peer.voiceChannelId === client.voiceChannelId) send(peer, payload);
      }
    },

    'voice:ring-all': (client, msg) => {
      const channelId = msg.channelId;
      const channel = Number.isInteger(channelId)
        ? (getChannel.get(channelId) as { id: number; name: string; type: string } | undefined)
        : undefined;
      if (!channel || channel.type !== 'voice') throw new HubError('INVALID_CHANNEL', 'Unknown voice channel');
      const payload = {
        type: 'voice:ring',
        ringId: Date.now(),
        channelId: channel.id,
        channelName: channel.name,
        fromUserId: client.user.id,
        fromUsername: visibleName(client.user),
        // The admin's sound, else the cached song (downloaded once), else the built-in ring.
        audioUrl: ring.audioUrl(),
      };
      for (const peer of clients) {
        if (peer.user.id !== client.user.id && peer.voiceChannelId !== channel.id) {
          send(peer, payload);
        }
      }
      const now = Date.now();
      const lastPush = lastRingPushAt.get(client.user.id);
      if (push.enabled && (lastPush === undefined || now - lastPush >= RING_PUSH_COOLDOWN_MS)) {
        lastRingPushAt.set(client.user.id, now);
        for (const [uid, at] of lastRingPushAt) if (now - at >= RING_PUSH_COOLDOWN_MS) lastRingPushAt.delete(uid);
        const inChannel = new Set([...clients].filter((c) => c.voiceChannelId === channel.id).map((c) => c.user.id));
        const ids = (allUsersForPush.all() as Array<{ id: number }>)
          .map((u) => u.id)
          .filter((id) => id !== client.user.id && !inChannel.has(id));
        const message = { kind: 'ring' as const, title: `${visibleName(client.user)} llama a todos`, body: `Únete a la sala ${channel.name}` };
        void push.notify(ids, message, isWatching);
      }
    },

    /** Su pantalla pasó a estar a la vista o dejó de estarlo (decide si sus avisos van al móvil). */
    'client:visibility': (client, msg) => {
      client.visible = msg.visible === true;
    },

    /** The client understands `playlist:patch` (sent after `hello`); it gets the full state now. */
    'playlist:caps': (client, msg) => {
      client.playlistPatch = msg.patch === PLAYLIST_PATCH_VERSION;
      sendPlaylistState(client);
    },

    /** The client saw a gap in the revisions (or lost its state): send the whole thing again. */
    'playlist:sync': (client) => {
      sendPlaylistState(client);
    },

    'playlist:add': async (client, msg) => {
      const url = await checkSharedMediaUrl(msg.url);
      if (!url) throw new HubError('INVALID_URL', 'Solo se aceptan enlaces https a sitios públicos (no IPs ni nombres de la red local)');
      if (playlist.queue.length >= MAX_QUEUE_LENGTH) throw new HubError('QUEUE_FULL', 'Playlist is full');
      const rawTitle = typeof msg.title === 'string' ? msg.title.trim() : '';
      const title = (rawTitle || url.href).slice(0, MAX_TITLE_LENGTH);
      const addedAt = Date.now();
      const { p } = nextQueuePosition.get() as { p: number };
      const id = Number(insertItem.run(url.href, title, client.user.id, p, addedAt).lastInsertRowid);
      const item: PlaylistItem = { id, url: url.href, title, addedBy: visibleName(client.user), addedAt };
      playlist.queue.push(item);
      if (playlist.currentIndex === -1) setPlayback({ currentIndex: 0, isPlaying: false, positionSec: 0 });
      broadcastPlaylist([{ op: 'add', items: [item] }]);
      // Pasted link without a title: look it up in the background and rename the item.
      if (!rawTitle) titleQueue.kick();
    },

    /** Adds several tracks in one message (imported playlists), up to the queue capacity; `play` starts the first added one. */
    'playlist:addMany': async (client, msg) => {
      if (!Array.isArray(msg.items) || msg.items.length === 0 || msg.items.length > MAX_QUEUE_LENGTH) {
        throw new HubError('INVALID_ACTION', 'items must be a non-empty list');
      }
      if (MAX_QUEUE_LENGTH - playlist.queue.length <= 0) throw new HubError('QUEUE_FULL', 'Playlist is full');
      const items = msg.items as Array<{ url?: unknown; title?: unknown }>;
      const checked = await checkSharedMediaUrls(items.map((raw) => raw?.url));
      // The queue may have changed while the names were resolved.
      const room = MAX_QUEUE_LENGTH - playlist.queue.length;
      if (room <= 0) throw new HubError('QUEUE_FULL', 'Playlist is full');
      const valid: Array<{ url: string; title: string }> = [];
      for (const [i, raw] of items.entries()) {
        const url = checked[i];
        if (!url) continue;
        const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
        valid.push({ url: url.href, title: (rawTitle || url.href).slice(0, MAX_TITLE_LENGTH) });
        if (valid.length >= room) break;
      }
      if (valid.length === 0) throw new HubError('INVALID_URL', 'Solo se aceptan enlaces https a sitios públicos (no IPs ni nombres de la red local)');
      const firstIndex = playlist.queue.length;
      const addedAt = Date.now();
      const insertAll = db.transaction(() => {
        let { p } = nextQueuePosition.get() as { p: number };
        for (const item of valid) {
          const id = Number(insertItem.run(item.url, item.title, client.user.id, p++, addedAt).lastInsertRowid);
          playlist.queue.push({ id, url: item.url, title: item.title, addedBy: visibleName(client.user), addedAt });
        }
      });
      insertAll();
      if (msg.play === true) setPlayback({ currentIndex: firstIndex, isPlaying: true, positionSec: 0 });
      else if (playlist.currentIndex === -1) setPlayback({ currentIndex: 0, isPlaying: false, positionSec: 0 });
      broadcastPlaylist([{ op: 'add', items: playlist.queue.slice(firstIndex) }]);
      titleQueue.kick();
    },

    'playlist:remove': (client, msg) => {
      const itemId = msg.itemId;
      const index = playlist.queue.findIndex((item) => item.id === itemId);
      if (index === -1) throw new HubError('NOT_FOUND', 'Playlist item not found');
      const owner = getItemOwner.get(itemId) as { addedBy: number | null } | undefined;
      if (client.user.role !== 'admin' && owner?.addedBy !== client.user.id) {
        throw new HubError('FORBIDDEN', 'Only the person who added it or an admin can remove this item');
      }
      deleteItem.run(itemId);
      playlist.queue.splice(index, 1);
      if (index < playlist.currentIndex) {
        setPlayback({ currentIndex: playlist.currentIndex - 1 });
      } else if (index === playlist.currentIndex) {
        // Removed the playing track: move to the next one (or stop at the end).
        if (playlist.currentIndex >= playlist.queue.length) {
          setPlayback({ currentIndex: playlist.queue.length - 1, isPlaying: false, positionSec: 0 });
        } else {
          setPlayback({ positionSec: 0 });
        }
      }
      broadcastPlaylist([{ op: 'remove', id: itemId as number }]);
    },

    'playlist:move': (_client, msg) => {
      const itemId = msg.itemId;
      const from = playlist.queue.findIndex((item) => item.id === itemId);
      if (from === -1) throw new HubError('NOT_FOUND', 'Playlist item not found');
      const toIndex = msg.toIndex;
      if (!Number.isInteger(toIndex) || (toIndex as number) < 0 || (toIndex as number) >= playlist.queue.length) {
        throw new HubError('INVALID_ACTION', 'Invalid index');
      }
      const to = toIndex as number;
      if (to !== from) {
        const currentId = playlist.queue[playlist.currentIndex]?.id;
        const [moved] = playlist.queue.splice(from, 1);
        playlist.queue.splice(to, 0, moved!);
        persistOrder(playlist.queue.map((item) => item.id));
        // Keep pointing at the same track; position/isPlaying/updatedAtMs stay untouched
        // so playback keeps representing the same real position.
        if (currentId !== undefined) {
          playlist.currentIndex = playlist.queue.findIndex((item) => item.id === currentId);
        }
      }
      broadcastPlaylist(to !== from ? [{ op: 'move', id: itemId as number, toIndex: to }] : []);
    },

    /**
     * Mixes the whole queue (tracks from different imported/saved playlists end up interleaved).
     * The current track moves to the front and keeps playing at the same real position; every
     * other track goes after it in random order. Like `playlist:move`, any member may do it.
     */
    'playlist:shuffle': () => {
      if (playlist.queue.length >= 2) {
        const current = playlist.queue[playlist.currentIndex];
        const rest = playlist.queue.filter((item) => item !== current);
        shuffleInPlace(rest);
        playlist.queue = current ? [current, ...rest] : rest;
        persistOrder(playlist.queue.map((item) => item.id));
        // Same track, now at index 0; position/isPlaying/updatedAtMs stay untouched.
        if (current) playlist.currentIndex = 0;
      }
      broadcastPlaylist([{ op: 'order', ids: playlist.queue.map((item) => item.id) }]);
    },

    'playlist:clear': (client) => {
      if (client.user.role !== 'admin') throw new HubError('FORBIDDEN', 'Admin only');
      clearItems.run();
      playlist.queue = [];
      setPlayback({ currentIndex: -1, isPlaying: false, positionSec: 0 });
      broadcastPlaylist([{ op: 'clear' }]);
    },

    'playlist:control': (_client, msg) => {
      if (playlist.queue.length === 0) throw new HubError('INVALID_ACTION', 'Playlist is empty');
      const position = msg.positionSec;
      if (position !== undefined && !isFiniteNonNegative(position)) {
        throw new HubError('INVALID_ACTION', 'positionSec must be a non-negative number');
      }
      switch (msg.action) {
        case 'play':
          setPlayback({ isPlaying: true, ...(position !== undefined ? { positionSec: position } : {}) });
          break;
        case 'pause':
          setPlayback({ isPlaying: false, ...(position !== undefined ? { positionSec: position } : {}) });
          break;
        case 'seek':
          if (position === undefined) throw new HubError('INVALID_ACTION', 'seek requires positionSec');
          setPlayback({ positionSec: position });
          break;
        case 'next':
          selectTrack(playlist.currentIndex + 1);
          break;
        case 'prev':
          selectTrack(Math.max(0, playlist.currentIndex - 1));
          break;
        case 'select': {
          const index = msg.index;
          if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= playlist.queue.length) {
            throw new HubError('INVALID_ACTION', 'Invalid index');
          }
          selectTrack(index as number);
          break;
        }
        default:
          throw new HubError('INVALID_ACTION', 'Unknown playlist action');
      }
      broadcastPlaylist();
    },

    // ---- jellyfin --------------------------------------------------------------
    /** Shared play/pause/seek/stop of the title the group is watching; any member may do it. */
    'jellyfin:control': (client, msg) => {
      const position = msg.positionSec;
      if (position !== undefined && !isFiniteNonNegative(position)) {
        throw new HubError('INVALID_ACTION', 'positionSec must be a non-negative number');
      }
      switch (msg.action) {
        case 'stop':
          return cinemaDo(() => cinema.stop());
        case 'play':
          return cinemaDo(() => cinema.play(position as number | undefined));
        case 'pause':
          return cinemaDo(() => cinema.pause(position as number | undefined));
        case 'seek':
          if (position === undefined) throw new HubError('INVALID_ACTION', 'seek requires positionSec');
          return cinemaDo(() => cinema.seek(position as number));
        case 'next':
          return cinemaDo(() => cinema.next(client.user.username));
        default:
          throw new HubError('INVALID_ACTION', 'Unknown jellyfin action');
      }
    },

    /** A viewer's player reached the end: the first report moves on to the next queued title. */
    'jellyfin:ended': (client, msg) => {
      if (typeof msg.itemId !== 'string') throw new HubError('INVALID_ACTION', 'itemId must be a string');
      if (cinema.ended(msg.itemId, client.user.username)) broadcastJellyfin();
    },

    /** Queue edits: any member reorders or plays an entry; removing is for whoever added it or an admin. */
    'jellyfin:queueRemove': (client, msg) => cinemaDo(() => cinema.remove(queueIdOf(msg), actorOf(client))),
    'jellyfin:queueMove': (_client, msg) => cinemaDo(() => cinema.move(queueIdOf(msg), msg.toIndex as number)),
    'jellyfin:queuePlay': (client, msg) => cinemaDo(() => cinema.playQueued(queueIdOf(msg), client.user.username)),
    'jellyfin:queueClear': (client) => {
      if (client.user.role !== 'admin') throw new HubError('FORBIDDEN', 'Admin only');
      cinemaDo(() => cinema.clear());
    },

    // ---- whiteboard ("Pizarrón") -------------------------------------------
    /** Opens the board: the client gets the full scene and starts receiving live updates. */
    'whiteboard:join': (client) => {
      client.whiteboard = true;
      send(client, { type: 'whiteboard:snapshot', elements: board.snapshot(), maxElements: board.options.maxElements });
      broadcastWhiteboardPeers();
    },

    'whiteboard:leave': (client) => {
      if (!client.whiteboard) return;
      client.whiteboard = false;
      broadcastWhiteboardPeers();
    },

    /** Changed elements (new, edited or deleted). Anyone may edit; the server merges by version. */
    'whiteboard:update': (client, msg) => {
      if (!client.whiteboard) throw new HubError('INVALID_ACTION', 'Open the whiteboard first');
      if (!Array.isArray(msg.elements) || msg.elements.length === 0 || msg.elements.length > MAX_ELEMENTS_PER_UPDATE) {
        throw new HubError('INVALID_ACTION', `elements must be a list of 1-${MAX_ELEMENTS_PER_UPDATE} items`);
      }
      const result = board.apply(msg.elements, client.user.id);
      if (result.accepted.length > 0) {
        sendToWhiteboard({ type: 'whiteboard:update', elements: result.accepted, userId: client.user.id }, client);
      }
      if (result.stale.length > 0) send(client, { type: 'whiteboard:update', elements: result.stale, userId: null });
      if (result.rejected.length > 0) {
        throw new HubError('INVALID_ACTION', board.size >= board.options.maxElements
          ? `The whiteboard is full (${board.options.maxElements} elements)`
          : 'Some whiteboard elements were refused', { rejected: result.rejected });
      }
    },

    /** Pointer position for live cursors: relayed, never stored. */
    'whiteboard:cursor': (client, msg) => {
      if (!client.whiteboard) return;
      const { x, y } = msg;
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return;
      const button = msg.button === 'down' ? 'down' : 'up';
      const tool = msg.tool === 'laser' ? 'laser' : 'pointer';
      sendToWhiteboard(
        { type: 'whiteboard:cursor', userId: client.user.id, username: visibleName(client.user), x, y, button, tool },
        client,
      );
    },

    'whiteboard:clear': (client) => {
      if (client.user.role !== 'admin') throw new HubError('FORBIDDEN', 'Admin only');
      const tombstones = board.clear(client.user.id);
      sendToWhiteboard({ type: 'whiteboard:update', elements: tombstones, userId: client.user.id, cleared: true });
    },

    /** Sent by clients when the current track finishes; deduplicated by itemId. */
    'playlist:ended': (_client, msg) => {
      const current = playlist.queue[playlist.currentIndex];
      if (!current || current.id !== msg.itemId) return; // stale or duplicate report
      selectTrack(playlist.currentIndex + 1);
      broadcastPlaylist();
    },
  };

  const handleMessage = (client: Client, raw: RawData) => {
    const now = Date.now();
    // Whiteboard frames (`{"type":"whiteboard:...`) use their own budget so drawing never
    // starves chat/playlist messages and vice versa.
    const isWhiteboard = raw.toString('latin1', 0, 30).includes('"whiteboard:');
    if (isWhiteboard) {
      if (now - client.wbRateWindowStart > RATE_WINDOW_MS) {
        client.wbRateWindowStart = now;
        client.wbRateCount = 0;
      }
      if (++client.wbRateCount > WHITEBOARD_RATE_MAX_MESSAGES) {
        if (client.wbRateCount === WHITEBOARD_RATE_MAX_MESSAGES + 1) {
          sendError(client, 'RATE_LIMITED', 'Too many whiteboard messages, slow down', 'whiteboard:update');
        }
        return;
      }
    } else {
      if (now - client.rateWindowStart > RATE_WINDOW_MS) {
        client.rateWindowStart = now;
        client.rateCount = 0;
      }
      if (++client.rateCount > RATE_MAX_MESSAGES) {
        sendError(client, 'RATE_LIMITED', 'Too many messages, slow down');
        return;
      }
    }

    let msg: unknown;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendError(client, 'BAD_REQUEST', 'Invalid JSON');
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof (msg as { type?: unknown }).type !== 'string') {
      sendError(client, 'BAD_REQUEST', 'Message must be an object with a string "type"');
      return;
    }
    const type = (msg as { type: string }).type;
    if (isWhiteboard !== type.startsWith('whiteboard:')) {
      sendError(client, 'BAD_REQUEST', 'Put "type" first in whiteboard messages', type);
      return;
    }
    const handler = Object.hasOwn(handlers, type) ? handlers[type] : undefined;
    if (!handler) {
      sendError(client, 'UNKNOWN_TYPE', `Unknown message type "${type}"`, type);
      return;
    }
    const fail = (err: unknown) => {
      if (err instanceof HubError) {
        sendError(client, err.code, err.message, type, err.extra);
      } else {
        server.log.error({ err, type }, 'ws handler failed');
        sendError(client, 'BAD_REQUEST', 'Internal error', type);
      }
    };
    try {
      // A few handlers (links that need a DNS check) finish later: their errors are answered the same way.
      const pending = handler(client, msg as Record<string, unknown>) as unknown;
      if (pending instanceof Promise) pending.catch(fail);
    } catch (err) {
      fail(err);
    }
  };

  // ---- connection lifecycle ------------------------------------------------
  const onConnection = (ws: WebSocket, req: IncomingMessage) => {
    // First of all, before any early return: a socket being refused can still receive a bad frame, and
    // an 'error' event without a listener ends the process.
    let username: string | undefined;
    ws.on('error', (err) => {
      // Anyone can cause these without an account: keep them out of the normal log.
      server.log[username ? 'warn' : 'debug']({ err, user: username }, 'ws client error');
    });

    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.length > 0 && !config.allowedOrigins.includes(origin.replace(/\/+$/, ''))) {
      ws.close(CLOSE_FORBIDDEN_ORIGIN, 'Forbidden origin');
      return;
    }

    // Only the session cookie: a token in the URL (`?token=`) would end up in access logs.
    const token = extractToken(parseCookies(req.headers.cookie), undefined, config);
    const session = resolveSession(token, db, config);
    if (!session) {
      ws.close(CLOSE_UNAUTHORIZED, 'Unauthorized');
      return;
    }
    const { user } = session;
    username = user.username;
    let open = 0;
    for (const c of clients) if (c.user.id === user.id) open++;
    if (open >= config.wsMaxConnectionsPerUser) {
      ws.close(CLOSE_TOO_MANY_CONNECTIONS, 'Too many connections');
      return;
    }

    const client: Client = {
      ws,
      user,
      sessionId: session.sessionId,
      voiceChannelId: null,
      playlistListening: false,
      playlistPatch: false,
      visible: false,
      playlistStale: false,
      alive: true,
      rateWindowStart: Date.now(),
      rateCount: 0,
      whiteboard: false,
      wbRateWindowStart: Date.now(),
      wbRateCount: 0,
    };
    clients.add(client);

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data) => handleMessage(client, data));
    ws.on('close', () => {
      staleClients.delete(client);
      if (!clients.delete(client)) return;
      try {
        broadcastPresence();
        if (client.whiteboard) broadcastWhiteboardPeers();
      } catch (err) {
        server.log.error({ err }, 'failed to broadcast presence after disconnect');
      }
    });

    send(client, {
      type: 'hello',
      // The avatar as its short reference, never the data URI (GET /api/auth/me has that).
      user: { ...user, avatarUrl: avatarOfUser(user.id) },
      serverNowMs: Date.now(),
      brand: getBrand(db),
      mentionsEveryone: getEveryoneWords(db),
      nekoEnabled: config.nekoEnabled,
      playlistPatch: PLAYLIST_PATCH_VERSION,
    });
    send(client, playlistMessage());
    send(client, jellyfinMessage());
    broadcastPresence();
  };
  wss.on('connection', onConnection);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Compared as text: `new URL()` throws on request targets such as `//`.
    const pathname = (req.url ?? '').split('?', 1)[0];
    if (pathname !== WS_PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.server.on('upgrade', onUpgrade);

  const closeSession = (sessionId: string) => {
    let n = 0;
    for (const c of clients) {
      if (c.sessionId !== sessionId) continue;
      c.ws.close(CLOSE_SESSION_ENDED, 'Session ended');
      n++;
    }
    return n;
  };

  const closeUserSessions = (userId: number, keepSessionId: string | null) => {
    let n = 0;
    for (const c of clients) {
      if (c.user.id !== userId || c.sessionId === keepSessionId) continue;
      c.ws.close(CLOSE_SESSION_ENDED, 'Session ended');
      n++;
    }
    return n;
  };

  const updateUser = (user: AuthUser) => {
    let online = false;
    for (const c of clients) {
      if (c.user.id !== user.id) continue;
      c.user = { ...c.user, username: user.username, displayName: user.displayName ?? null };
      online = true;
    }
    const name = visibleName(user);
    broadcast({ type: 'user:updated', user: { id: user.id, username: name, avatarUrl: avatarOfUser(user.id) } });
    if (online) broadcastPresence();
    // The shared queue keeps the adder's name as text: refresh it from the database.
    const names = new Map((loadQueue.all() as Array<{ id: number; addedBy: string | null }>).map((r) => [r.id, r.addedBy]));
    const renamed: PlaylistOp[] = [];
    for (const item of playlist.queue) {
      const next = names.get(item.id);
      if (next && next !== item.addedBy) {
        item.addedBy = next;
        renamed.push({ op: 'update', id: item.id, addedBy: next });
      }
    }
    if (renamed.length > 0) broadcastPlaylist(renamed);
  };

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      // Sessions also end by expiry (or from another process): re-check on every beat.
      let active = true;
      try {
        active = isSessionActive(db, c.sessionId);
      } catch {
        /* database closing: leave it to shutdown */
      }
      if (!active) {
        c.ws.close(CLOSE_UNAUTHORIZED, 'Session expired');
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        /* socket already closing */
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    broadcast,
    broadcastChannels: () => broadcast({ type: 'channels:updated', channels: listChannels(db) }),
    getPlaylistState: () => playlist,
    getPresence,
    getJellyfinState: () => jellyfin,
    selectJellyfin: (item, username) => {
      cinema.start(item, username);
      broadcastJellyfin();
    },
    enqueueJellyfin: (items, actor) => {
      // JellyfinRoomError (queue full) reaches the REST route, which answers 409.
      const added = cinema.enqueue(items, actor);
      broadcastJellyfin();
      return added;
    },
    closeSession,
    closeUserSessions,
    updateUser,
    leaveVoiceSession: (userId, sessionId) => {
      let changed = false;
      const elsewhere = new Set<number>();
      for (const c of clients) {
        if (c.user.id !== userId || c.voiceChannelId === null) continue;
        if (c.sessionId === sessionId) {
          c.voiceChannelId = null;
          changed = true;
        } else {
          elsewhere.add(c.voiceChannelId);
        }
      }
      if (changed) broadcastPresence();
      return elsewhere;
    },
    voiceChannelsOfSession: (sessionId) => {
      const channels = new Set<number>();
      for (const c of clients) if (c.sessionId === sessionId && c.voiceChannelId !== null) channels.add(c.voiceChannelId);
      return channels;
    },
    close: async () => {
      titleQueue.close();
      clearInterval(heartbeat);
      clearInterval(cinemaSaver);
      clearInterval(staleSweep);
      saveCinema();
      server.server.off('upgrade', onUpgrade);
      for (const c of clients) c.ws.close(1001, 'Server shutting down');
      clients.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
