import type {
  Channel,
  ChannelReadState,
  ChannelType,
  ChatMessage,
  ChatReaction,
  LiveKitTokenResponse,
  MediaSearchResult,
  PlaylistPreview,
  SavedPlaylistDetail,
  SavedPlaylistSummary,
  SpotifyPreview,
  NekoConfig,
  StickerPack,
  StickerInfo,
  FavoriteSticker,
  StickerCollection,
  StickerGalleryAuthor,
  VideoStickerClip,
  PresenceUser,
  User,
} from '../types/discord.js';
import type { JellyfinItem, JellyfinPlayback, JellyfinStatus } from '../types/jellyfin.js';
import type { CropRect } from '../utils/stickerImage.js';
import { androidClientHeaders, clearAndroidPush, registerAndroidPush, unregisterAndroidPush } from '../utils/androidShell.js';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function normalizeUser(raw: unknown): User {
  const obj = asRecord(raw);
  const candidate = 'user' in obj ? asRecord(obj.user) : obj;
  const role = candidate.role === 'admin' ? 'admin' : 'member';
  return {
    id: Number(candidate.id ?? 0),
    username: String(candidate.username ?? ''),
    ...(candidate.displayName !== undefined
      ? { displayName: typeof candidate.displayName === 'string' ? candidate.displayName : null }
      : {}),
    ...(candidate.avatarUrl !== undefined
      ? { avatarUrl: typeof candidate.avatarUrl === 'string' ? candidate.avatarUrl : null }
      : {}),
    role,
  };
}

export function normalizeChannel(raw: unknown): Channel {
  const obj = asRecord(raw);
  const candidate = 'channel' in obj ? asRecord(obj.channel) : obj;
  return {
    id: Number(candidate.id ?? 0),
    name: String(candidate.name ?? ''),
    type: candidate.type === 'voice' ? 'voice' : 'text',
    nsfw: candidate.nsfw === true,
    createdAt:
      typeof candidate.createdAt === 'string'
        ? candidate.createdAt
        : typeof candidate.created_at === 'string'
          ? candidate.created_at
          : undefined,
  };
}

export function normalizeMessage(raw: unknown): ChatMessage {
  const obj = asRecord(raw);
  const candidate = 'message' in obj && typeof obj.message === 'object' ? asRecord(obj.message) : obj;
  const rawCreatedAt = candidate.createdAt ?? candidate.created_at;
  const createdAt =
    typeof rawCreatedAt === 'number'
      ? rawCreatedAt
      : typeof rawCreatedAt === 'string' && rawCreatedAt.length > 0
        ? rawCreatedAt
        : Date.now();
  const rawAttachment = candidate.attachmentUrl ?? candidate.attachment_url;
  return {
    id: Number(candidate.id ?? Date.now()),
    channelId: Number(candidate.channelId ?? candidate.channel_id ?? 0),
    userId: Number(candidate.userId ?? candidate.user_id ?? 0),
    username: String(candidate.username ?? candidate.author ?? 'Usuario'),
    content: String(candidate.content ?? ''),
    ...(typeof candidate.avatarUrl === 'string' && candidate.avatarUrl
      ? { avatarUrl: candidate.avatarUrl }
      : {}),
    ...(typeof rawAttachment === 'string' && rawAttachment.length > 0
      ? { attachmentUrl: rawAttachment }
      : {}),
    createdAt,
    ...(typeof candidate.editedAt === 'number' ? { editedAt: candidate.editedAt } : {}),
    ...(typeof candidate.pinnedAt === 'number' ? { pinnedAt: candidate.pinnedAt } : {}),
    ...(typeof candidate.replyToId === 'number' ? { replyToId: candidate.replyToId } : {}),
    ...(candidate.reply && typeof candidate.reply === 'object' ? { reply: candidate.reply as ChatMessage['reply'] } : {}),
    ...(Array.isArray(candidate.reactions) ? { reactions: candidate.reactions as ChatReaction[] } : {}),
  };
}

async function parseErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: string; message?: string };
      if (parsed.error) return parsed.error;
      if (parsed.message) return parsed.message;
    } catch {
      return text;
    }
  }
  return response.statusText || `Request failed with status ${response.status}`;
}

/** Plazo normal de una petición: con la VPN reconectando, un fetch podría quedarse colgado. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Plazo de lo que hace trabajar al servidor (yt-dlp, Spotify, convertir un vídeo). */
export const SLOW_REQUEST_TIMEOUT_MS = 120_000;

interface RequestOptions {
  /** Milisegundos hasta abortar; `null` sin plazo. Por defecto REQUEST_TIMEOUT_MS, y sin plazo si se sube un archivo. */
  timeoutMs?: number | null;
}

async function requestJson<T>(path: string, init?: RequestInit, options: RequestOptions = {}): Promise<T> {
  // Una subida (Blob, File) tarda lo que tarde la conexión de quien sube: no se le pone plazo.
  const uploading = init?.body !== undefined && init.body !== null && typeof init.body !== 'string';
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : uploading ? null : REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = timeoutMs === null ? undefined : setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const outer = init?.signal;
  const forward = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', forward, { once: true });
  }
  try {
    return await sendRequest<T>(path, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) throw new ApiError('El servidor tardó demasiado en responder. Inténtalo de nuevo.', 408);
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    outer?.removeEventListener('abort', forward);
  }
}

async function sendRequest<T>(path: string, init: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
  }
  if (init?.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    throw new ApiError(await parseErrorMessage(response), response.status);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

/**
 * Files above this go up in parts (backend/src/routes/fileUploads.ts): a CDN in front of the server (Cloudflare,
 * 100 MB per request on its free plan) would refuse them in one request.
 */
export const CHUNKED_UPLOAD_FROM_BYTES = 8 * 1024 * 1024;

type StoredChatFile = { url: string; name: string; size: number; folder: string };

/**
 * Sends `file` in parts, in order. Returns null when the server has no part uploads (older backend), so the caller
 * falls back to one request. If a part fails, the upload is cancelled on the server and the error goes up.
 */
async function uploadInParts(file: File, query: URLSearchParams): Promise<StoredChatFile | null> {
  const startQuery = new URLSearchParams(query);
  startQuery.set('size', String(file.size));
  let started: { uploadId: string; chunkBytes: number };
  try {
    started = await requestJson('/api/files/uploads?' + startQuery.toString(), {
      method: 'POST',
      headers: { 'X-Upload-Type': file.type || 'application/octet-stream' },
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
  const base = `/api/files/uploads/${encodeURIComponent(started.uploadId)}`;
  const chunk = Math.max(1, started.chunkBytes);
  try {
    let offset = 0;
    while (offset < file.size) {
      const res = await requestJson<{ received: number }>(`${base}?offset=${offset}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file.slice(offset, offset + chunk),
      });
      if (res.received <= offset) throw new ApiError('La subida no avanzó. Inténtalo de nuevo.', 500);
      offset = res.received;
    }
    return await requestJson<StoredChatFile>(`${base}/complete`, { method: 'POST' });
  } catch (err) {
    void sendRequest(base, { method: 'DELETE' }).catch(() => undefined);
    throw err;
  }
}

export interface RingSoundStatus {
  custom: { name: string; mime: string; size: number; durationMs: number; uploadedAt: number } | null;
  /** Where the ring plays from now (preview). */
  url: string;
  maxBytes: number;
  maxSeconds: number;
  /** How long a ring sounds on the clients. */
  callSeconds: number;
}

export function buildWebSocketUrl(
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${loc.host}/ws`;
}

export interface ChatFileMeta {
  id: string;
  name: string;
  size: number;
  folder: string;
  createdAt: number;
  /** Set by the server for files the browser may play inline. */
  kind?: 'video';
  mimeType?: string;
  /** Display size of a video (rotation applied), when the server could read it. */
  width?: number;
  height?: number;
}

export const stickerImageUrl = (id: string) => `/api/stickers/${id}/image`;
export const stickerSoundUrl = (id: string) => `/api/stickers/${id}/sound`;

export const api = {
  jellyfinStatus: () => requestJson<JellyfinStatus>('/api/jellyfin/status'),
  jellyfinViews: () => requestJson<{ items: JellyfinItem[] }>('/api/jellyfin/views'),
  jellyfinItems: (q: { parentId?: string; search?: string; start?: number; limit?: number }) => {
    const params = new URLSearchParams();
    if (q.parentId) params.set('parentId', q.parentId);
    if (q.search) params.set('search', q.search);
    if (q.start) params.set('start', String(q.start));
    if (q.limit) params.set('limit', String(q.limit));
    return requestJson<{ items: JellyfinItem[]; total: number }>(`/api/jellyfin/items?${params}`);
  },
  jellyfinWatch: (itemId: string) =>
    requestJson<{ ok: true }>('/api/jellyfin/watch', { method: 'POST', body: JSON.stringify({ itemId }) }),
  /** Appends a title (or every episode of a series/season) to the shared queue. */
  jellyfinQueue: (itemId: string) =>
    requestJson<{ ok: true; added: number; requested: number }>('/api/jellyfin/queue', {
      method: 'POST',
      body: JSON.stringify({ itemId }),
    }),
  jellyfinPlayback: (itemId: string, audioStreamIndex?: number) =>
    requestJson<JellyfinPlayback>('/api/jellyfin/playback', {
      method: 'POST',
      body: JSON.stringify(audioStreamIndex === undefined ? { itemId } : { itemId, audioStreamIndex }),
    }),
  /** Ends this viewer's transcode; uses sendBeacon so it also works while the page unloads. */
  jellyfinStop: (playSessionId: string) => {
    const body = JSON.stringify({ playSessionId });
    if (typeof navigator !== 'undefined' && navigator.sendBeacon?.('/api/jellyfin/playback/stop', new Blob([body], { type: 'text/plain' }))) return;
    void fetch('/api/jellyfin/playback/stop', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, credentials: 'include', keepalive: true }).catch(() => {});
  },

  async register(input: {
    username: string;
    password: string;
    inviteCode: string;
  }): Promise<User> {
    const data = await requestJson<unknown>('/api/auth/register', {
      method: 'POST',
      headers: androidClientHeaders(),
      body: JSON.stringify(input),
    });
    void registerAndroidPush();
    return normalizeUser(data);
  },

  async login(input: { username: string; password: string }): Promise<User> {
    const data = await requestJson<unknown>('/api/auth/login', {
      method: 'POST',
      headers: androidClientHeaders(),
      body: JSON.stringify(input),
    });
    void registerAndroidPush();
    return normalizeUser(data);
  },

  async logout(): Promise<void> {
    await unregisterAndroidPush();
    try {
      await requestJson<unknown>('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // 401: la sesión ya no existía, así que su tópico tampoco. Sin red la sesión sigue y los avisos también.
      if (err instanceof ApiError && err.status === 401) clearAndroidPush();
      throw err;
    }
    clearAndroidPush();
  },

  /** Every registered user (public fields), for the members panel: online or not. */
  async listUsers(): Promise<PresenceUser[]> {
    const data = await requestJson<{ users?: Array<Record<string, unknown>> }>('/api/users');
    return (Array.isArray(data.users) ? data.users : [])
      .map((u): PresenceUser => ({
        userId: Number(u.id),
        username: String(u.username ?? ''),
        avatarUrl: typeof u.avatarUrl === 'string' && u.avatarUrl ? u.avatarUrl : null,
        ...(u.role === 'admin' || u.role === 'member' ? { role: u.role } : {}),
      }))
      .filter((u) => Number.isInteger(u.userId) && u.userId > 0 && u.username !== '');
  },

  async me(): Promise<User | null> {
    try {
      const data = await requestJson<unknown>('/api/auth/me');
      return normalizeUser(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        return null;
      }
      throw err;
    }
  },

  async listChannels(): Promise<Channel[]> {
    const data = await requestJson<unknown>('/api/channels');
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(asRecord(data).channels)
        ? (asRecord(data).channels as unknown[])
        : [];
    return rawList.map(normalizeChannel);
  },

  async createChannel(input: { name: string; type: ChannelType; nsfw?: boolean }): Promise<Channel> {
    const data = await requestJson<unknown>('/api/channels', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return normalizeChannel(data);
  },

  /** Marks or unmarks an existing text channel as NSFW (admin only). */
  async setChannelNsfw(channelId: number, nsfw: boolean): Promise<Channel> {
    const data = await requestJson<unknown>(`/api/channels/${channelId}`, {
      method: 'PATCH',
      body: JSON.stringify({ nsfw }),
    });
    return normalizeChannel(data);
  },

  /** NSFW channels whose warning the signed-in user already accepted (on any device). */
  async getNsfwAcks(): Promise<number[]> {
    const data = await requestJson<{ channelIds?: unknown[] }>('/api/channels/nsfw-acks');
    return (data.channelIds ?? []).map(Number).filter((id) => Number.isInteger(id));
  },

  /** Remembers on the server that the signed-in user accepted a NSFW channel's warning. */
  async acceptNsfwChannel(channelId: number): Promise<void> {
    await requestJson<unknown>(`/api/channels/${channelId}/nsfw-ack`, { method: 'PUT' });
  },

  async deleteChannel(channelId: number): Promise<void> {
    await requestJson<unknown>(`/api/channels/${channelId}`, {
      method: 'DELETE',
    });
  },

  /** Last read message and unread count of every text channel, for the signed-in user. */
  async getReadStates(): Promise<ChannelReadState[]> {
    const data = await requestJson<{ reads?: unknown[] }>('/api/channels/reads');
    return (data.reads ?? []).flatMap((r) => {
      const rec = asRecord(r);
      const channelId = Number(rec.channelId);
      if (!Number.isInteger(channelId)) return [];
      return [{ channelId, lastReadId: Number(rec.lastReadId) || 0, unread: Number(rec.unread) || 0 }];
    });
  },

  /** Moves the read marker of a channel forward; resolves with the marker the server keeps. */
  async markChannelRead(channelId: number, messageId: number): Promise<number> {
    const data = await requestJson<{ lastReadId?: number }>(`/api/channels/${channelId}/read`, {
      method: 'PUT',
      body: JSON.stringify({ messageId }),
    });
    return Number(data.lastReadId) || messageId;
  },

  async getChannelPins(channelId: number): Promise<ChatMessage[]> {
    const data = await requestJson<{ messages?: unknown[] }>(`/api/channels/${channelId}/pins`);
    return (data.messages ?? []).map(normalizeMessage);
  },

  /** Latest page of a channel, or the page just before message `before` (oldest first). */
  async getChannelMessages(channelId: number, before?: number): Promise<ChatMessage[]> {
    const data = await requestJson<unknown>(
      `/api/channels/${channelId}/messages${before ? `?before=${before}` : ''}`,
    );
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(asRecord(data).messages)
        ? (asRecord(data).messages as unknown[])
        : [];
    return rawList.map(normalizeMessage);
  },

  async getLiveKitToken(channelId: number, includeViewer = false): Promise<LiveKitTokenResponse> {
    const data = await requestJson<unknown>('/api/media/livekit-token', {
      method: 'POST',
      body: JSON.stringify(includeViewer ? { channelId, includeViewer: true } : { channelId }),
    });
    const obj = asRecord(data);
    return {
      token: typeof data === 'string' ? data : String(obj.token ?? ''),
      url:
        typeof obj.url === 'string'
          ? obj.url
          : typeof obj.livekitUrl === 'string'
            ? obj.livekitUrl
            : undefined,
      ...(typeof obj.viewerToken === 'string' && obj.viewerToken.length > 0
        ? { viewerToken: obj.viewerToken }
        : {}),
    };
  },

  async getNekoConfig(): Promise<NekoConfig> {
    const data = await requestJson<unknown>('/api/media/neko-config');
    const obj = asRecord(data);
    const login = obj.login ? asRecord(obj.login) : null;
    const rawUrl = obj.url ?? obj.path ?? obj.wsPath ?? '/neko/';
    return {
      ...(typeof obj.enabled === 'boolean' ? { enabled: obj.enabled } : {}),
      url: typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/neko/',
      displayName: String(obj.displayName ?? obj.username ?? ''),
      ...(typeof obj.avatarUrl === 'string' && obj.avatarUrl ? { avatarUrl: obj.avatarUrl } : {}),
      isAdmin: Boolean(obj.isAdmin),
      ...(login && typeof login.usr === 'string' && typeof login.pwd === 'string'
        ? { login: { usr: login.usr, pwd: login.pwd } }
        : {}),
    };
  },

  async searchMedia(query: string): Promise<MediaSearchResult[]> {
    const data = await requestJson<{ results?: MediaSearchResult[] }>(
      `/api/media/search?q=${encodeURIComponent(query)}`,
      undefined,
      { timeoutMs: SLOW_REQUEST_TIMEOUT_MS },
    );
    return Array.isArray(data.results) ? data.results : [];
  },

  async getPlaylistPreview(url: string): Promise<PlaylistPreview> {
    return requestJson<PlaylistPreview>(`/api/media/playlist-info?url=${encodeURIComponent(url)}`, undefined, {
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  },

  async listSavedPlaylists(): Promise<SavedPlaylistSummary[]> {
    const data = await requestJson<{ playlists?: SavedPlaylistSummary[] }>('/api/playlists');
    return Array.isArray(data.playlists) ? data.playlists : [];
  },

  async getSavedPlaylist(id: number): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>(`/api/playlists/${id}`);
  },

  async saveYouTubePlaylist(url: string, name?: string): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>('/api/playlists', {
      method: 'POST',
      body: JSON.stringify({ url, ...(name ? { name } : {}) }),
    }, { timeoutMs: SLOW_REQUEST_TIMEOUT_MS });
  },

  async getSpotifyPreview(url: string): Promise<SpotifyPreview> {
    return requestJson<SpotifyPreview>(`/api/media/spotify-info?url=${encodeURIComponent(url)}`, undefined, {
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  },

  async saveSpotifyPlaylist(url: string): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>('/api/playlists', { method: 'POST', body: JSON.stringify({ url }) }, {
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  },

  async savePastedPlaylist(name: string, text: string): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>('/api/playlists/paste', { method: 'POST', body: JSON.stringify({ name, text }) }, {
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  },

  /** Guarda la cola compartida actual como una lista nueva. */
  async saveQueueAsPlaylist(name: string, tracks: Array<{ url: string; title?: string }>): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>('/api/playlists/queue', {
      method: 'POST',
      body: JSON.stringify({ name, tracks }),
    });
  },

  /** Añade una canción al final de una lista guardada. */
  async addTrackToSavedPlaylist(listId: number, track: { url: string; title?: string }): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>(`/api/playlists/${listId}/items`, {
      method: 'POST',
      body: JSON.stringify(track),
    });
  },

  /** Cambia la coincidencia de YouTube de una pista; «Actualizar» no la sobrescribe. */
  async replaceSavedTrack(
    listId: number,
    itemId: number,
    pick: { url: string; title: string; channel: string | null; durationSec: number | null; thumbnail: string | null },
  ): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>(`/api/playlists/${listId}/items/${itemId}`, {
      method: 'PUT',
      body: JSON.stringify(pick),
    });
  },

  async refreshSavedPlaylist(id: number): Promise<SavedPlaylistDetail> {
    return requestJson<SavedPlaylistDetail>(`/api/playlists/${id}/refresh`, { method: 'POST' }, {
      timeoutMs: SLOW_REQUEST_TIMEOUT_MS,
    });
  },

  async deleteSavedPlaylist(id: number): Promise<void> {
    await requestJson<void>(`/api/playlists/${id}`, { method: 'DELETE' });
  },

  async updateProfile(input: {
    username?: string;
    displayName?: string | null;
    avatarUrl?: string | null;
  }): Promise<User> {
    const data = await requestJson<unknown>('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    return normalizeUser(data);
  },

  /** Changes the signed-in user's password; the server closes every other session of the account. */
  async changePassword(input: { currentPassword: string; newPassword: string }): Promise<{ revokedSessions: number }> {
    const data = await requestJson<{ revokedSessions?: unknown }>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return { revokedSessions: Number(data?.revokedSessions) || 0 };
  },

  async getBrand(): Promise<{ name: string; tagline: string }> {
    return requestJson<{ name: string; tagline: string }>('/api/brand');
  },

  /** Admin only. The server validates, stores and broadcasts `brand:updated`. */
  async getMentionWords(): Promise<string[]> {
    const data = await requestJson<{ everyone?: unknown }>('/api/mentions');
    return Array.isArray(data.everyone) ? data.everyone.filter((w): w is string => typeof w === 'string') : [];
  },

  async updateMentionWords(everyone: string[]): Promise<string[]> {
    const data = await requestJson<{ everyone?: unknown }>('/api/mentions', {
      method: 'PUT',
      body: JSON.stringify({ everyone }),
    });
    return Array.isArray(data.everyone) ? data.everyone.filter((w): w is string => typeof w === 'string') : everyone;
  },

  /** «Llamar a todos» sound (admin): the uploaded one, or `custom: null` for the default ring. */
  async getRingSound(): Promise<RingSoundStatus> {
    return requestJson<RingSoundStatus>('/api/ring-sound');
  },

  /** Replaces the «Llamar a todos» sound; the server checks the real type, size and duration. */
  async uploadRingSound(file: File): Promise<RingSoundStatus> {
    return requestJson<RingSoundStatus>(`/api/ring-sound?name=${encodeURIComponent(file.name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  },

  /** Back to the default ring (the uploaded file is deleted from the server). */
  async resetRingSound(): Promise<RingSoundStatus> {
    return requestJson<RingSoundStatus>('/api/ring-sound', { method: 'DELETE' });
  },

  async updateBrand(input: { tagline: string }): Promise<{ name: string; tagline: string }> {
    return requestJson<{ name: string; tagline: string }>('/api/brand', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },

  async getInviteInfo(): Promise<{ inviteCode: string; inviteBaseUrl?: string | null }> {
    return requestJson<{ inviteCode: string; inviteBaseUrl?: string | null }>('/api/auth/invite-info');
  },

  async uploadChatImage(dataUrl: string, channelId?: number): Promise<{ url: string }> {
    return requestJson<{ url: string }>('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({ dataUrl, channelId }),
    });
  },

  async uploadChatFile(
    file: File,
    opts: { folder?: string; channelId?: number } = {},
  ): Promise<{ url: string; name: string; size: number; folder: string }> {
    const query = new URLSearchParams({ name: file.name });
    if (opts.folder?.trim()) query.set('folder', opts.folder.trim());
    else if (opts.channelId !== undefined) query.set('channelId', String(opts.channelId));
    if (file.size > CHUNKED_UPLOAD_FROM_BYTES) {
      const stored = await uploadInParts(file, query);
      if (stored) return stored;
    }
    return requestJson(`/api/files?${query.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  },

  async getChatFileMeta(fileUrl: string): Promise<ChatFileMeta> {
    return requestJson<ChatFileMeta>(`${fileUrl}/meta`);
  },

  async listFileFolders(): Promise<string[]> {
    return (await requestJson<{ folders: string[] }>('/api/files/folders')).folders;
  },

  async listStickers(): Promise<StickerPack[]> {
    const data = await requestJson<{ packs?: StickerPack[] }>('/api/stickers');
    return Array.isArray(data.packs) ? data.packs : [];
  },

  async listStickerFavorites(): Promise<{ ids: string[]; stickers: FavoriteSticker[] }> {
    const data = await requestJson<{ ids?: string[]; stickers?: FavoriteSticker[] }>('/api/stickers/favorites');
    return {
      ids: Array.isArray(data.ids) ? data.ids : [],
      stickers: Array.isArray(data.stickers) ? data.stickers : [],
    };
  },

  /** One sticker's details (whether it has a sound), for any sticker that appears in a chat. */
  async getStickerInfo(id: string): Promise<StickerInfo | null> {
    const data = await requestJson<{ sticker?: StickerInfo }>(`/api/stickers/${encodeURIComponent(id)}`);
    return data.sticker ?? null;
  },

  /** The current user's own (personal) stickers. */
  async listMyStickers(): Promise<StickerInfo[]> {
    const data = await requestJson<{ personal?: StickerInfo[] }>('/api/stickers');
    return Array.isArray(data.personal) ? data.personal : [];
  },

  async createPersonalSticker(image: Blob, name: string): Promise<StickerInfo> {
    const data = await requestJson<{ sticker: StickerInfo }>(
      `/api/stickers/personal?name=${encodeURIComponent(name)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: image },
    );
    return data.sticker;
  },

  async renameSticker(id: string, name: string): Promise<void> {
    await requestJson<unknown>(`/api/stickers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  },

  async deleteSticker(id: string): Promise<void> {
    await requestJson<unknown>(`/api/stickers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async setStickerFavorite(stickerId: string, favorite: boolean): Promise<void> {
    await requestJson<unknown>(`/api/stickers/${encodeURIComponent(stickerId)}/favorite`, {
      method: favorite ? 'PUT' : 'DELETE',
    });
  },

  async importStickerPack(file: File): Promise<StickerPack> {
    const data = await requestJson<{ pack: StickerPack }>(
      `/api/stickers/packs?name=${encodeURIComponent(file.name)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file },
    );
    return data.pack;
  },

  async putStickerSound(stickerId: string, file: File): Promise<{ soundMs: number }> {
    return requestJson(`/api/stickers/${encodeURIComponent(stickerId)}/sound`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  },

  async deleteStickerSound(stickerId: string): Promise<void> {
    await requestJson<unknown>(`/api/stickers/${encodeURIComponent(stickerId)}/sound`, { method: 'DELETE' });
  },

  /** Every sticker made by people, grouped by author (the Stickers activity gallery). */
  async listStickerGallery(): Promise<StickerGalleryAuthor[]> {
    const data = await requestJson<{ authors?: StickerGalleryAuthor[] }>('/api/stickers/gallery');
    return Array.isArray(data.authors) ? data.authors : [];
  },

  /** Packs made by anyone, or only the ones in my bar (in its order). */
  async listStickerCollections(onlyBar = false): Promise<StickerCollection[]> {
    const data = await requestJson<{ collections?: StickerCollection[] }>(
      `/api/stickers/collections${onlyBar ? '?bar=1' : ''}`,
    );
    return Array.isArray(data.collections) ? data.collections : [];
  },

  async createStickerCollection(body: { name: string; stickerIds: string[]; coverId?: string | null }): Promise<StickerCollection> {
    const data = await requestJson<{ collection: StickerCollection }>('/api/stickers/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return data.collection;
  },

  async updateStickerCollection(
    id: string,
    body: { name?: string; stickerIds?: string[]; coverId?: string | null },
  ): Promise<StickerCollection> {
    const data = await requestJson<{ collection: StickerCollection }>(`/api/stickers/collections/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return data.collection;
  },

  async deleteStickerCollection(id: string): Promise<void> {
    await requestJson<unknown>(`/api/stickers/collections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async setStickerCollectionInBar(id: string, inBar: boolean): Promise<void> {
    await requestJson<unknown>(`/api/stickers/collections/${encodeURIComponent(id)}/bar`, { method: inBar ? 'PUT' : 'DELETE' });
  },

  /** Whether the server can turn videos into stickers, and its limits. */
  async getVideoStickerStatus(): Promise<{ available: boolean; maxSec: number; maxUploadBytes: number }> {
    return requestJson('/api/stickers/video');
  },

  /** Converts (part of) an uploaded video; nothing is saved until the sticker is created. */
  async convertVideoToSticker(file: Blob, start?: number, end?: number, crop?: CropRect | null): Promise<VideoStickerClip> {
    const q = new URLSearchParams();
    if (start !== undefined) q.set('start', start.toFixed(2));
    if (end !== undefined) q.set('end', end.toFixed(2));
    if (crop) q.set('crop', [crop.x, crop.y, crop.w, crop.h].map((n) => n.toFixed(4)).join(','));
    const qs = q.toString();
    return requestJson(`/api/stickers/video/upload${qs ? `?${qs}` : ''}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  },

  /** Converts a stretch of a video link (YouTube and other sites the playlist accepts). */
  async convertLinkToSticker(url: string, start: number, end: number): Promise<VideoStickerClip> {
    return requestJson('/api/stickers/video/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, start, end }),
    }, { timeoutMs: SLOW_REQUEST_TIMEOUT_MS });
  },

  async deleteStickerPack(id: string): Promise<void> {
    await requestJson<unknown>(`/api/stickers/packs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};
