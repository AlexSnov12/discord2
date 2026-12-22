/**
 * Server-side Jellyfin client for the «Jellyfin» shared activity.
 *
 * The API key (JELLYFIN_API_KEY) only ever travels from this process to Jellyfin, in the
 * `Authorization` header: every URL handed to the browser points at /api/jellyfin/* on this
 * backend, and HLS playlists coming back from Jellyfin are rewritten to drop the key Jellyfin
 * embeds in them.
 */
import type { AppConfig } from './config.js';

const JSON_TIMEOUT_MS = 10_000;
const USER_CACHE_MS = 10 * 60 * 1000;
const TICKS_PER_SEC = 10_000_000;

/** Jellyfin item ids: 32 hex chars (canonical) or a dashed GUID. */
export const JELLYFIN_ID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** Query parameters that may carry the API key in URLs produced by Jellyfin. */
const KEY_PARAMS = new Set(['api_key', 'apikey', 'x-emby-token', 'token']);

export class JellyfinError extends Error {
  constructor(
    readonly code: 'JELLYFIN_DISABLED' | 'JELLYFIN_UNREACHABLE' | 'JELLYFIN_AUTH' | 'JELLYFIN_NOT_FOUND' | 'JELLYFIN_ERROR',
    message: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
  }
}

export interface JellyfinItem {
  id: string;
  name: string;
  type: string;
  isFolder: boolean;
  /** Movie, Episode, Video…: something the group can watch. */
  playable: boolean;
  collectionType: string | null;
  seriesName: string | null;
  seasonName: string | null;
  indexNumber: number | null;
  parentIndexNumber: number | null;
  productionYear: number | null;
  runtimeSec: number | null;
  overview: string | null;
  childCount: number | null;
  hasImage: boolean;
}

export interface JellyfinTrack {
  index: number;
  label: string;
  language: string | null;
  isDefault: boolean;
}

export interface JellyfinSubtitle extends JellyfinTrack {
  /** Sidecar WebVTT through this backend; null for image subtitles (PGS/VobSub) the browser cannot draw. */
  url: string | null;
}

export interface JellyfinPlayback {
  kind: 'direct' | 'hls';
  url: string;
  playSessionId: string;
  mediaSourceId: string;
  runtimeSec: number | null;
  /** Average bitrate of what this viewer receives (file bitrate when direct), if Jellyfin knows it. */
  bitrateBps: number | null;
  audioTracks: JellyfinTrack[];
  subtitles: JellyfinSubtitle[];
}

/** One device id per Discord 2 user, so Jellyfin keeps each viewer's transcode apart. */
export function deviceIdFor(userId: number): string {
  return `discord2-u${userId}`;
}

/** Removes every query parameter that could carry the Jellyfin API key from a (relative) URL. */
export function stripKeyParams(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  if (q === -1) return rawUrl;
  const params = new URLSearchParams(rawUrl.slice(q + 1));
  for (const key of [...params.keys()]) if (KEY_PARAMS.has(key.toLowerCase())) params.delete(key);
  const rest = params.toString();
  return rest ? `${rawUrl.slice(0, q)}?${rest}` : rawUrl.slice(0, q);
}

/** Audio bitrate a client may ask for in an HLS request (stereo AAC/Opus never needs more). */
export const MAX_HLS_AUDIO_BITRATE = 320_000;
/** Lowest per-viewer cap when the shared budget is split among many viewers. */
export const MIN_VIEWER_BITRATE = 1_000_000;

/**
 * Enforces the bitrate cap on the query of an HLS request (playlist or segment) before it goes to
 * Jellyfin, so a browser cannot raise its own quality by editing the URL:
 *  - `VideoBitrate` is clamped to `cap`, and added when missing (without it Jellyfin may copy the
 *    source video stream at whatever bitrate the file has);
 *  - `MaxStreamingBitrate` is clamped when present, `AudioBitrate` to MAX_HLS_AUDIO_BITRATE;
 *  - `static` is dropped (it would turn `stream.mp4` into the original file, uncapped).
 * Parameter names are matched case-insensitively (ASP.NET does) and duplicates collapse to one.
 * Values that are already under the cap are left exactly as Jellyfin wrote them, so a normal
 * request is not altered (an altered one could restart the transcode).
 */
export function capHlsQuery(query: string, cap: number): string {
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query);
  const out = new URLSearchParams();
  const seen = new Map<string, string>();
  const limits: Record<string, number> = { videobitrate: cap, maxstreamingbitrate: cap, audiobitrate: MAX_HLS_AUDIO_BITRATE };
  for (const [key, value] of params) {
    const lower = key.toLowerCase();
    if (lower === 'static') continue;
    const limit = limits[lower];
    if (limit === undefined) {
      out.append(key, value);
      continue;
    }
    if (seen.has(lower)) continue;
    const n = Number(value);
    const capped = /^\d+$/.test(value) && n > 0 && n <= limit ? value : String(limit);
    seen.set(lower, capped);
    out.append(key, capped);
  }
  if (!seen.has('videobitrate')) out.append('VideoBitrate', String(cap));
  return out.toString();
}

/**
 * Splits the Jellyfin bitrate budget among the people watching: each viewer gets
 * min(JELLYFIN_MAX_BITRATE, JELLYFIN_TOTAL_BITRATE / viewers), never below MIN_VIEWER_BITRATE.
 * A viewer counts while their player keeps fetching media (segments or Range requests) within
 * `windowMs`. The cap is decided when a viewer starts a title (PlaybackInfo); someone joining
 * later lowers the cap of the next title (or quality switch) of those already watching, not of
 * the transcode in progress, which keeps running without restarts.
 */
export class ViewerBudget {
  private readonly lastSeen = new Map<number, number>();

  constructor(
    readonly perViewerMax: number,
    readonly total: number,
    private readonly windowMs = 45_000,
    private readonly now: () => number = Date.now,
  ) {}

  touch(userId: number): void {
    this.lastSeen.set(userId, this.now());
  }

  /** People watching right now (pruning the ones who stopped). */
  activeViewers(): number {
    const cutoff = this.now() - this.windowMs;
    for (const [id, at] of this.lastSeen) if (at < cutoff) this.lastSeen.delete(id);
    return this.lastSeen.size;
  }

  /** Cap for `userId`, counting them as a viewer. */
  capFor(userId: number): number {
    this.touch(userId);
    const share = Math.floor(this.total / Math.max(1, this.activeViewers()));
    return Math.max(Math.min(MIN_VIEWER_BITRATE, this.perViewerMax), Math.min(this.perViewerMax, share));
  }
}

/**
 * Maps a URL found in a Jellyfin HLS playlist to one the browser may fetch: relative URLs stay
 * relative (they resolve under /api/jellyfin/hls/videos/… because the proxy mirrors Jellyfin's
 * path), root-relative or absolute ones are re-rooted under the proxy. The key is always dropped.
 */
function rewritePlaylistUrl(url: string, proxyPrefix: string): string {
  let out = url;
  const abs = /^https?:\/\/[^/]+(\/.*)$/i.exec(out);
  if (abs) out = abs[1]!;
  if (out.startsWith('/')) out = `${proxyPrefix}${out.replace(/^\/+/, '')}`;
  return stripKeyParams(out);
}

/** Rewrites an m3u8 playlist so no line or URI attribute carries the API key. */
export function rewriteM3u8(body: string, proxyPrefix = '/api/jellyfin/hls/'): string {
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed === '') return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${rewritePlaylistUrl(uri, proxyPrefix)}"`);
      }
      return rewritePlaylistUrl(trimmed, proxyPrefix);
    })
    .join('\n');
}

/**
 * Validates the path part of an HLS proxy request (`videos/<id>/…`). Returns the normalised
 * Jellyfin path (`/videos/<id>/…`) or null when it points anywhere else.
 */
export function safeHlsPath(path: string): string | null {
  const m = /^videos\/([^/]+)\/([A-Za-z0-9_.\-/]+)$/i.exec(path);
  if (!m || !JELLYFIN_ID_RE.test(m[1]!)) return null;
  const rest = m[2]!;
  if (rest.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  if (!/\.(m3u8|ts|mp4|m4s|aac|vtt)$/i.test(rest)) return null;
  return `/videos/${m[1]}/${rest}`;
}

/** Device profile for Chromium (browser and Electron): direct play when it can, else HLS H.264/AAC. */
export function browserDeviceProfile(maxBitrate: number): Record<string, unknown> {
  const videoCodecs = 'h264,vp8,vp9,av1';
  const audioCodecs = 'aac,mp3,opus,flac,vorbis';
  return {
    Name: 'Discord 2',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: maxBitrate,
    MusicStreamingTranscodingBitrate: 192_000,
    DirectPlayProfiles: [
      { Container: 'mp4,m4v', Type: 'Video', VideoCodec: videoCodecs, AudioCodec: audioCodecs },
      { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9,av1', AudioCodec: 'opus,vorbis' },
      { Container: 'mkv', Type: 'Video', VideoCodec: videoCodecs, AudioCodec: audioCodecs },
    ],
    TranscodingProfiles: [
      {
        Container: 'ts',
        Type: 'Video',
        VideoCodec: 'h264',
        AudioCodec: 'aac',
        Context: 'Streaming',
        Protocol: 'hls',
        MaxAudioChannels: '2',
        MinSegments: 1,
        BreakOnNonKeyFrames: true,
      },
    ],
    ContainerProfiles: [],
    CodecProfiles: [
      {
        Type: 'Video',
        Codec: 'h264',
        Conditions: [
          { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '52', IsRequired: false },
          { Condition: 'NotEquals', Property: 'IsAnamorphic', Value: 'true', IsRequired: false },
          { Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'high|main|baseline|constrained baseline', IsRequired: false },
        ],
      },
      {
        // 10-bit H.264 does not decode in Chromium.
        Type: 'Video',
        Codec: 'h264',
        Conditions: [{ Condition: 'LessThanEqual', Property: 'VideoBitDepth', Value: '8', IsRequired: false }],
      },
    ],
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'External' },
      { Format: 'srt', Method: 'External' },
      { Format: 'subrip', Method: 'External' },
      { Format: 'ass', Method: 'External' },
      { Format: 'ssa', Method: 'External' },
    ],
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ticksToSec = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n > 0 ? n / TICKS_PER_SEC : null;
};

const PLAYABLE_TYPES = new Set(['Movie', 'Episode', 'Video', 'MusicVideo', 'Trailer']);

export function normalizeItem(raw: Record<string, unknown>): JellyfinItem {
  const type = str(raw.Type) ?? 'Unknown';
  const isFolder = raw.IsFolder === true;
  const imageTags = raw.ImageTags && typeof raw.ImageTags === 'object' ? (raw.ImageTags as Record<string, unknown>) : {};
  return {
    id: String(raw.Id ?? ''),
    name: str(raw.Name) ?? 'Sin título',
    type,
    isFolder,
    playable: !isFolder && (PLAYABLE_TYPES.has(type) || raw.MediaType === 'Video'),
    collectionType: str(raw.CollectionType),
    seriesName: str(raw.SeriesName),
    seasonName: str(raw.SeasonName),
    indexNumber: num(raw.IndexNumber),
    parentIndexNumber: num(raw.ParentIndexNumber),
    productionYear: num(raw.ProductionYear),
    runtimeSec: ticksToSec(raw.RunTimeTicks),
    overview: str(raw.Overview)?.slice(0, 1200) ?? null,
    childCount: num(raw.ChildCount),
    hasImage: typeof imageTags.Primary === 'string' || typeof raw.SeriesPrimaryImageTag === 'string',
  };
}

function trackLabel(stream: Record<string, unknown>, fallback: string): string {
  return str(stream.DisplayTitle) ?? str(stream.Title) ?? str(stream.Language) ?? fallback;
}

export class JellyfinClient {
  private userId: string | null = null;
  private userIdAt = 0;

  constructor(private readonly config: AppConfig) {}

  get enabled(): boolean {
    return Boolean(this.config.jellyfinUrl && this.config.jellyfinApiKey);
  }

  authHeader(deviceId = 'discord2-backend'): string {
    return `MediaBrowser Client="Discord 2", Device="Discord 2", DeviceId="${deviceId}", Version="1.0.0", Token="${this.config.jellyfinApiKey ?? ''}"`;
  }

  url(path: string): string {
    return `${this.config.jellyfinUrl}${path}`;
  }

  /** Raw request to Jellyfin with the key in the header; throws JellyfinError when unreachable. */
  async request(
    path: string,
    init: { method?: string; body?: unknown; deviceId?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    if (!this.enabled) throw new JellyfinError('JELLYFIN_DISABLED', 'Jellyfin no está configurado');
    const headers: Record<string, string> = { authorization: this.authHeader(init.deviceId), ...init.headers };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    try {
      return await fetch(this.url(path), {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch {
      throw new JellyfinError('JELLYFIN_UNREACHABLE', 'Jellyfin no responde');
    }
  }

  async json<T = Record<string, unknown>>(path: string, init: Parameters<JellyfinClient['request']>[1] = {}): Promise<T> {
    const res = await this.request(path, init);
    if (res.status === 401 || res.status === 403) {
      throw new JellyfinError('JELLYFIN_AUTH', 'Jellyfin rechazó la clave API', res.status);
    }
    if (res.status === 404) throw new JellyfinError('JELLYFIN_NOT_FOUND', 'No existe en Jellyfin', 404);
    if (!res.ok) throw new JellyfinError('JELLYFIN_ERROR', `Jellyfin respondió ${res.status}`, res.status);
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  /** Jellyfin user whose libraries are browsed (JELLYFIN_USER, else the first administrator). */
  async getUserId(): Promise<string> {
    if (this.userId && Date.now() - this.userIdAt < USER_CACHE_MS) return this.userId;
    const users = await this.json<Array<Record<string, unknown>>>('/Users');
    if (!Array.isArray(users) || users.length === 0) {
      throw new JellyfinError('JELLYFIN_ERROR', 'Jellyfin no tiene usuarios');
    }
    const wanted = this.config.jellyfinUser?.toLowerCase();
    const active = users.filter((u) => !(u.Policy as { IsDisabled?: boolean } | undefined)?.IsDisabled);
    const pick = wanted
      ? users.find((u) => String(u.Name ?? '').toLowerCase() === wanted)
      : (active.find((u) => (u.Policy as { IsAdministrator?: boolean } | undefined)?.IsAdministrator) ?? active[0]);
    if (!pick) {
      throw new JellyfinError('JELLYFIN_ERROR', wanted ? `No existe el usuario de Jellyfin «${this.config.jellyfinUser}»` : 'Sin usuarios activos');
    }
    this.userId = String(pick.Id);
    this.userIdAt = Date.now();
    return this.userId;
  }

  async status(): Promise<{ serverName: string | null; version: string | null }> {
    const info = await this.json('/System/Info/Public');
    await this.getUserId(); // checks the key too
    return { serverName: str(info.ServerName), version: str(info.Version) };
  }

  async views(): Promise<JellyfinItem[]> {
    const userId = await this.getUserId();
    const res = await this.json<{ Items?: Array<Record<string, unknown>> }>(`/UserViews?userId=${userId}`);
    return (res.Items ?? [])
      .map(normalizeItem)
      .filter((v) => v.collectionType === null || ['movies', 'tvshows', 'homevideos', 'musicvideos', 'mixed', 'folders'].includes(v.collectionType));
  }

  async items(opts: { parentId?: string; search?: string; start: number; limit: number }): Promise<{ items: JellyfinItem[]; total: number }> {
    const userId = await this.getUserId();
    const q = new URLSearchParams({
      userId,
      startIndex: String(opts.start),
      limit: String(opts.limit),
      fields: 'Overview,ChildCount,PrimaryImageAspectRatio',
      enableImageTypes: 'Primary',
      imageTypeLimit: '1',
    });
    if (opts.search) {
      q.set('searchTerm', opts.search);
      q.set('recursive', 'true');
      q.set('includeItemTypes', 'Movie,Series,Episode,Video');
      q.set('sortBy', 'SortName');
    } else {
      if (opts.parentId) q.set('parentId', opts.parentId);
      q.set('sortBy', 'ParentIndexNumber,IndexNumber,SortName');
      q.set('sortOrder', 'Ascending');
    }
    const res = await this.json<{ Items?: Array<Record<string, unknown>>; TotalRecordCount?: number }>(`/Items?${q}`);
    const items = (res.Items ?? []).map(normalizeItem);
    return { items, total: num(res.TotalRecordCount) ?? items.length };
  }

  /** Everything watchable under a series, season or folder, in viewing order (for «add all to queue»). */
  async playableChildren(parentId: string, limit: number): Promise<JellyfinItem[]> {
    const userId = await this.getUserId();
    const q = new URLSearchParams({
      userId,
      parentId,
      recursive: 'true',
      includeItemTypes: 'Movie,Episode,Video,MusicVideo',
      sortBy: 'ParentIndexNumber,IndexNumber,SortName',
      sortOrder: 'Ascending',
      limit: String(limit),
      enableImageTypes: 'Primary',
      imageTypeLimit: '1',
    });
    const res = await this.json<{ Items?: Array<Record<string, unknown>> }>(`/Items?${q}`);
    return (res.Items ?? []).map(normalizeItem).filter((i) => i.playable);
  }

  async item(id: string): Promise<JellyfinItem> {
    const userId = await this.getUserId();
    return normalizeItem(await this.json(`/Items/${id}?userId=${userId}`));
  }

  /**
   * Asks Jellyfin how this user's browser should play the item: straight from the file when the
   * codecs fit (seekable with Range), or an HLS transcode capped at `maxBitrate` (this viewer's
   * share of the budget, at most JELLYFIN_MAX_BITRATE). Jellyfin only offers direct play when the
   * file's bitrate fits under that cap.
   */
  async playback(
    itemId: string,
    userId: number,
    opts: { audioStreamIndex?: number; maxBitrate?: number } = {},
  ): Promise<JellyfinPlayback> {
    const jfUser = await this.getUserId();
    const maxBitrate = Math.min(opts.maxBitrate ?? this.config.jellyfinMaxBitrate, this.config.jellyfinMaxBitrate);
    const deviceId = deviceIdFor(userId);
    const info = await this.json<Record<string, unknown>>(`/Items/${itemId}/PlaybackInfo?userId=${jfUser}`, {
      method: 'POST',
      deviceId,
      body: {
        UserId: jfUser,
        DeviceProfile: browserDeviceProfile(maxBitrate),
        MaxStreamingBitrate: maxBitrate,
        StartTimeTicks: 0,
        AutoOpenLiveStream: true,
        EnableDirectPlay: true,
        EnableDirectStream: true,
        EnableTranscoding: true,
        AllowVideoStreamCopy: true,
        AllowAudioStreamCopy: true,
        // Subtitles are drawn by the browser from sidecar WebVTT, never burnt in.
        SubtitleStreamIndex: -1,
        ...(opts.audioStreamIndex !== undefined ? { AudioStreamIndex: opts.audioStreamIndex } : {}),
      },
    });
    const sources = Array.isArray(info.MediaSources) ? (info.MediaSources as Array<Record<string, unknown>>) : [];
    const source = sources[0];
    if (!source) throw new JellyfinError('JELLYFIN_ERROR', 'Jellyfin no ofrece ninguna fuente para este vídeo');
    const playSessionId = str(info.PlaySessionId) ?? '';
    const mediaSourceId = String(source.Id ?? itemId);
    const streams = Array.isArray(source.MediaStreams) ? (source.MediaStreams as Array<Record<string, unknown>>) : [];
    const defaultAudio = num(source.DefaultAudioStreamIndex);

    const audioTracks: JellyfinTrack[] = streams
      .filter((s) => s.Type === 'Audio')
      .map((s) => ({
        index: Number(s.Index),
        label: trackLabel(s, `Audio ${s.Index}`),
        language: str(s.Language),
        isDefault: num(s.Index) === defaultAudio || (defaultAudio === null && s.IsDefault === true),
      }));
    const subtitles: JellyfinSubtitle[] = streams
      .filter((s) => s.Type === 'Subtitle')
      .map((s) => {
        const index = Number(s.Index);
        const text = s.IsTextSubtitleStream === true;
        return {
          index,
          label: trackLabel(s, `Subtítulos ${index}`),
          language: str(s.Language),
          isDefault: s.IsDefault === true,
          url: text ? `/api/jellyfin/subtitles/${itemId}/${encodeURIComponent(mediaSourceId)}/${index}.vtt` : null,
        };
      });

    // A non-default audio track can only be honoured by Jellyfin remuxing/transcoding.
    const wantsOtherAudio = opts.audioStreamIndex !== undefined && opts.audioStreamIndex !== defaultAudio;
    const transcodingUrl = str(source.TranscodingUrl);
    const canDirect = (source.SupportsDirectPlay === true || source.SupportsDirectStream === true) && !wantsOtherAudio;

    let kind: JellyfinPlayback['kind'];
    let url: string;
    if (canDirect || !transcodingUrl) {
      kind = 'direct';
      const q = new URLSearchParams({ mediaSourceId, playSessionId });
      url = `/api/jellyfin/direct/${itemId}?${q}`;
    } else {
      kind = 'hls';
      url = rewritePlaylistUrl(transcodingUrl, '/api/jellyfin/hls/');
    }
    const transcodeBitrate = kind === 'hls' ? num(Number(new URLSearchParams(transcodingUrl!.split('?')[1] ?? '').get('VideoBitrate'))) : null;
    const bitrateBps = transcodeBitrate && transcodeBitrate > 0 ? transcodeBitrate : num(source.Bitrate);
    return { kind, url, playSessionId, mediaSourceId, runtimeSec: ticksToSec(source.RunTimeTicks), bitrateBps, audioTracks, subtitles };
  }

  /** Stops the transcode of one play session (best effort). */
  async stopEncoding(userId: number, playSessionId: string): Promise<void> {
    const q = new URLSearchParams({ deviceId: deviceIdFor(userId), playSessionId });
    try {
      await this.request(`/Videos/ActiveEncodings?${q}`, { method: 'DELETE', deviceId: deviceIdFor(userId) });
    } catch {
      /* Jellyfin drops idle transcodes by itself */
    }
  }
}
