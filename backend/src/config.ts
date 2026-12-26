import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface AppConfig {
  /** HTTP port the backend listens on (behind Caddy). */
  port: number;
  host: string;
  isProduction: boolean;
  /** SQLite database path (use ':memory:' for tests). */
  dbPath: string;
  /** HMAC-SHA256 secret for session JWTs. */
  jwtSecret: string;
  /** Session lifetime in seconds. */
  sessionTtlSec: number;
  /** Lifetime of a session opened from the Android app (MOBILE_SESSION_TTL_SEC); renewed on every app start. */
  mobileSessionTtlSec: number;
  /** Mark the session cookie as Secure (HTTPS only); then it is named `__Host-d2_session`. */
  cookieSecure: boolean;
  /**
   * Still accept (and migrate) the pre-`__Host-` `d2_session` cookie (SESSION_COOKIE_LEGACY, on by default).
   * Turn it off once every client has been back once: then a cookie planted from a sibling subdomain is ignored.
   */
  legacySessionCookie: boolean;
  /** Code required to register (SERVER_INVITE_CODE). */
  inviteCode: string;
  /** Origin used to build the invite link shown to admins (INVITE_BASE_URL, else the public origin). */
  inviteBaseUrl: string | null;
  /**
   * The address users should use (PUBLIC_ORIGIN, e.g. https://concord.example.com behind a CDN), or null when not
   * set. When set, clients that open the site on another of its addresses (SITE_DOMAIN, DUCKDNS_DOMAIN) move to it
   * keeping their session (routes/server.ts). Only the explicit variable counts: nothing is moved by default.
   */
  publicOrigin: string | null;
  /**
   * Bind each move code to the browser that asked for it with a cookie for the parent domain both addresses share
   * (HANDOFF_BIND_COOKIE, on by default; routes/server.ts). Turn it off only if that parent is a public suffix.
   */
  handoffBindCookie: boolean;
  /** Username granted admin on registration while no admin exists yet (besides the first user). */
  adminUsername: string | null;
  livekitApiKey: string;
  livekitApiSecret: string;
  /**
   * Lifetime of the LiveKit join tokens (LIVEKIT_TOKEN_TTL_SEC). Short: it only has to last until the client
   * connects (LiveKit then refreshes it on the open connection), so a leaked token is soon useless.
   */
  livekitTokenTtlSec: number;
  /** Internal HTTP URL for LiveKit server-to-server RoomService API. */
  livekitInternalUrl: string;
  /**
   * Absolute wss:// URL the browser uses to reach LiveKit, or null to let the client derive it. Derived from the
   * direct address (SITE_DOMAIN/DUCKDNS_DOMAIN with its port) before PUBLIC_ORIGIN: the public origin may sit
   * behind a CDN (Cloudflare), and calls must not depend on it.
   */
  livekitPublicUrl: string | null;
  /** Whether the shared Neko browser activity is active (NEKO_ENABLED, true by default). */
  nekoEnabled: boolean;
  /**
   * Avisos push de la app Android por un servidor ntfy propio (sin Google/FCM). `url` vacío = desactivado.
   * `url`: desde el backend (puede ser interno); `publicUrl`: el que usa la app; `token`: el del usuario de ntfy
   * con permiso de escritura en `topicPrefix*` (nunca va a la app).
   */
  push: { url: string | null; publicUrl: string | null; token: string | null; topicPrefix: string };
  nekoPath: string;
  nekoPassword: string | null;
  nekoAdminPassword: string | null;
  nekoInternalUrl: string;
  /**
   * Browser origins allowed to open the WebSocket and to send state-changing requests (besides the request's
   * own host). Empty = only the request's own host for HTTP, no Origin check for the WebSocket.
   */
  allowedOrigins: string[];
  /** Open WebSockets one user may keep at once (WS_MAX_CONNECTIONS_PER_USER); more are refused. */
  wsMaxConnectionsPerUser: number;
  audioProxyEnabled: boolean;
  ytDlpPath: string;
  ytdlpCookiesPath: string | null;
  /** Directory where the video relay caches yt-dlp downloads (TikTok). */
  videoCacheDir: string;
  /** Song used as the «Llamar a todos» ring (CALL_RING_URL); null = only the built-in ring tone. */
  callRingUrl: string | null;
  /** Where the ring song is cached (RING_CACHE_DIR, else `ring/` next to the database). */
  ringCacheDir: string;
  /**
   * Technical logs the apps send to diagnose failures (calls, screen share, connection, updates): no messages,
   * media, passwords or IP addresses (clientLogs.ts, docs/registros-diagnostico.md).
   */
  clientLogs: {
    /** CLIENT_LOGS_ENABLED (default on). */
    enabled: boolean;
    /** CLIENT_LOGS_DIR, else `client-logs/` next to the database. One JSON-lines file per day. */
    dir: string;
    /** CLIENT_LOGS_RETENTION_DAYS: older day files are deleted. */
    retentionDays: number;
    /** CLIENT_LOGS_MAX_MB_PER_DAY: past this, the day's file takes nothing more. */
    maxBytesPerDay: number;
  };
  /** Minimum pause between YouTube searches made while resolving Spotify/pasted tracks. */
  ytSearchGapMs: number;
  /** Directory where generic chat files (documents, archives, executables…) are stored permanently. */
  filesDir: string;
  /** Maximum size in bytes of a single chat file upload. */
  maxFileBytes: number;
  /** Chat files one user may keep in total, in bytes (USER_FILES_QUOTA_MB; 0 = no quota). */
  userFilesQuotaBytes: number;
  /** Free space that must remain on the files disk after an upload (FILES_MIN_FREE_MB). */
  filesMinFreeBytes: number;
  /** Sticker import limits (STICKER_* env vars). */
  stickerMaxZipBytes: number;
  stickerMaxCount: number;
  stickerMaxImageBytes: number;
  stickerMaxSoundBytes: number;
  stickerMaxSoundSec: number;
  /** Minimum time between sticker reactions of one user (server-enforced). */
  stickerReactionCooldownMs: number;
  /** Personal (user-made) stickers: max per user and minimum time between creations. */
  stickerPersonalMax: number;
  stickerPersonalCooldownMs: number;
  stickerCollectionsMax: number;
  stickerCollectionSizeMax: number;
  /** ffmpeg / ffprobe for stickers made from a video (missing → the option is hidden). */
  ffmpegPath: string;
  ffprobePath: string;
  stickerVideoMaxSec: number;
  stickerVideoMaxUploadBytes: number;
  stickerVideoMaxDownloadBytes: number;
  /** Whole job (download + conversion) deadline. */
  stickerVideoTimeoutMs: number;
  /** `nice` level for ffmpeg and the clip download; 0 runs them at normal priority. */
  stickerVideoNice: number;
  /** Jobs waiting behind the one running; more are refused (one conversion at a time). */
  stickerVideoMaxQueue: number;
  /** Whiteboard ("Pizarrón") limits (WHITEBOARD_* env vars). */
  whiteboardMaxImageBytes: number;
  whiteboardMaxImages: number;
  whiteboardMaxElements: number;
  audioProxyMaxConcurrent: number;
  /** yt-dlp processes running at once for titles, searches, imports and video downloads (YTDLP_MAX_CONCURRENT). */
  ytDlpMaxConcurrent: number;
  /** Failed logins/sign-ups allowed per client IP within `loginFailureWindowSec` (LOGIN_MAX_FAILURES_PER_IP). */
  loginMaxFailuresPerIp: number;
  /** Failed logins allowed per username within `loginFailureWindowSec` (LOGIN_MAX_FAILURES_PER_USER). */
  loginMaxFailuresPerUser: number;
  loginFailureWindowSec: number;
  /** Lifetime of the one-time Neko auto-login password handed to the browser (NEKO_LOGIN_TTL_SEC). */
  nekoLoginTtlSec: number;
  /** Jellyfin base URL reachable from the backend (JELLYFIN_URL); null disables the activity. */
  jellyfinUrl: string | null;
  /** Jellyfin API key: server-side only, never sent to the browser. */
  jellyfinApiKey: string | null;
  /** Jellyfin user whose libraries are browsed (JELLYFIN_USER); null = first administrator. */
  jellyfinUser: string | null;
  /** Bitrate cap (bps) per viewer for direct play and transcodes (JELLYFIN_MAX_BITRATE). */
  jellyfinMaxBitrate: number;
  /** Bitrate budget (bps) shared by everyone watching at once (JELLYFIN_TOTAL_BITRATE). */
  jellyfinTotalBitrate: number;
  /**
   * Which proxies may set X-Forwarded-For (TRUST_PROXY, Fastify `trustProxy`). Default `loopback`: only Caddy,
   * which talks to the backend over 127.0.0.1. A number trusts that many hops; `true` trusts anyone (unsafe:
   * any client could fake its IP and skip the per-IP login limits).
   */
  trustProxy: boolean | number | string;
  /** Automatic backups (BACKUP_*). `dir` null = disabled. */
  backup: BackupConfig;
}

export interface BackupConfig {
  /** Destination folder (inside the container: the host folder mounted at /backups). Null = disabled. */
  dir: string | null;
  /** How many daily snapshots to keep (newest per day). */
  keepDaily: number;
  /** How many weekly snapshots to keep (newest per ISO week), besides the daily ones. */
  keepWeekly: number;
  /** Local hour (0-23, TZ) of the daily backup. Another one runs shortly after start. */
  hour: number;
  /** Delay before the backup made at start. */
  startDelayMs: number;
  /** Chat files are copied only while their total size stays under this; above it they are skipped. */
  chatFilesMaxBytes: number;
  /** Free space that must remain on the destination after a backup. */
  minFreeBytes: number;
}

const MIN_JWT_SECRET_LENGTH = 16;

/** Song of the «Llamar a todos» ring when CALL_RING_URL is not set. */
export const DEFAULT_CALL_RING_URL = 'https://www.youtube.com/watch?v=Oul16InkxWg';

/** `ring/` next to the database file (the data volume in Docker); a temp folder for in-memory DBs. */
function ringDirFor(dbPath: string): string {
  return dataDirFor(dbPath, 'ring');
}

/** `<name>/` next to the database file (the data volume in Docker); a temp folder for in-memory DBs. */
function dataDirFor(dbPath: string, name: string): string {
  return dbPath === ':memory:' || dbPath.startsWith('file:') ? join(tmpdir(), `discord2-${name}`) : join(dirname(dbPath), name);
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** TRUST_PROXY: unset → `loopback`; true/false; an integer = hops; anything else = addresses/CIDRs/keywords. */
function parseTrustProxy(value: string | undefined): boolean | number | string {
  const v = value?.trim().toLowerCase();
  if (!v) return 'loopback';
  if (['true', 'yes', 'on'].includes(v)) return true;
  if (['false', 'no', 'off', '0'].includes(v)) return false;
  if (/^\d+$/.test(v)) return Number(v);
  return value!.trim();
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function parseIntInRange(
  name: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  errors: string[],
): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be an integer between ${min} and ${max} (got "${value}")`);
    return fallback;
  }
  return n;
}

function originFor(host: string, port: string | null): string {
  return port && port !== '443' ? `https://${host}:${port}` : `https://${host}`;
}

/**
 * Public origins the site answers on, main one first: SITE_DOMAIN (own domain, e.g. yo.jsnov.com)
 * and then DUCKDNS_DOMAIN, which stays alive while installed apps move to the new domain.
 */
function deriveSiteOrigins(env: NodeJS.ProcessEnv): string[] {
  const port = nonEmpty(env.AIRVPN_PORT_HTTPS);
  const origins: string[] = [];
  const site = nonEmpty(env.SITE_DOMAIN);
  if (site) origins.push(originFor(site.replace(/\.+$/, '').toLowerCase(), port));
  const duck = nonEmpty(env.DUCKDNS_DOMAIN);
  if (duck) {
    const host = duck.endsWith('.duckdns.org') ? duck : `${duck}.duckdns.org`;
    const origin = originFor(host, port);
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/** PUBLIC_ORIGIN without the trailing slash, or null when unset. */
function explicitPublicOrigin(env: NodeJS.ProcessEnv): string | null {
  return nonEmpty(env.PUBLIC_ORIGIN)?.replace(/\/+$/, '') ?? null;
}

/**
 * Loads and validates configuration from environment variables.
 * Throws a single Error listing every problem found.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];
  const isProduction = env.NODE_ENV === 'production';

  const required = (name: string): string => {
    const value = nonEmpty(env[name]);
    if (!value) errors.push(`${name} is required`);
    return value ?? '';
  };

  const jwtSecret = required('JWT_SECRET');
  const inviteCode = required('SERVER_INVITE_CODE');
  const livekitApiKey = required('LIVEKIT_API_KEY');
  const livekitApiSecret = required('LIVEKIT_API_SECRET');
  const livekitInternalUrl = nonEmpty(env.LIVEKIT_URL) ?? 'http://127.0.0.1:7880';

  if (jwtSecret && jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    errors.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }

  const port = parseIntInRange('PORT', env.PORT, 3000, 1, 65535, errors);
  const sessionTtlSec = parseIntInRange('SESSION_TTL_SEC', env.SESSION_TTL_SEC, 60 * 60 * 24 * 30, 60, 60 * 60 * 24 * 365, errors);
  const mobileSessionTtlSec = parseIntInRange(
    'MOBILE_SESSION_TTL_SEC',
    env.MOBILE_SESSION_TTL_SEC,
    60 * 60 * 24 * 180,
    60,
    60 * 60 * 24 * 365,
    errors,
  );
  const maxFileBytes = parseIntInRange('MAX_FILE_BYTES', env.MAX_FILE_BYTES, 2 * 1024 ** 3, 1, 2 ** 40, errors);
  const audioProxyMaxConcurrent = parseIntInRange('AUDIO_PROXY_MAX_CONCURRENT', env.AUDIO_PROXY_MAX_CONCURRENT, 2, 1, 16, errors);

  const stickerMaxZipBytes = parseIntInRange('STICKER_MAX_ZIP_BYTES', env.STICKER_MAX_ZIP_BYTES, 10 * 1024 * 1024, 1024, 200 * 1024 * 1024, errors);
  const stickerMaxCount = parseIntInRange('STICKER_MAX_COUNT', env.STICKER_MAX_COUNT, 60, 1, 500, errors);
  const stickerMaxImageBytes = parseIntInRange('STICKER_MAX_IMAGE_BYTES', env.STICKER_MAX_IMAGE_BYTES, 500 * 1024, 1024, 10 * 1024 * 1024, errors);
  const stickerMaxSoundBytes = parseIntInRange('STICKER_MAX_SOUND_BYTES', env.STICKER_MAX_SOUND_BYTES, 300 * 1024, 1024, 5 * 1024 * 1024, errors);
  const stickerMaxSoundSec = parseIntInRange('STICKER_MAX_SOUND_SEC', env.STICKER_MAX_SOUND_SEC, 10, 1, 60, errors);

  const stickerReactionCooldownMs = parseIntInRange('STICKER_REACTION_COOLDOWN_MS', env.STICKER_REACTION_COOLDOWN_MS, 5000, 0, 600_000, errors);
  const stickerPersonalMax = parseIntInRange('STICKER_PERSONAL_MAX', env.STICKER_PERSONAL_MAX, 100, 1, 1000, errors);
  const stickerPersonalCooldownMs = parseIntInRange('STICKER_PERSONAL_COOLDOWN_MS', env.STICKER_PERSONAL_COOLDOWN_MS, 3000, 0, 600_000, errors);
  const stickerCollectionsMax = parseIntInRange('STICKER_COLLECTIONS_MAX', env.STICKER_COLLECTIONS_MAX, 20, 1, 500, errors);
  const stickerCollectionSizeMax = parseIntInRange('STICKER_COLLECTION_SIZE_MAX', env.STICKER_COLLECTION_SIZE_MAX, 60, 1, 500, errors);
  const stickerVideoMaxSec = parseIntInRange('STICKER_VIDEO_MAX_SEC', env.STICKER_VIDEO_MAX_SEC, 10, 1, 30, errors);
  const stickerVideoMaxUploadBytes = parseIntInRange('STICKER_VIDEO_MAX_UPLOAD_BYTES', env.STICKER_VIDEO_MAX_UPLOAD_BYTES, 25 * 1024 * 1024, 64 * 1024, 200 * 1024 * 1024, errors);
  const stickerVideoMaxDownloadBytes = parseIntInRange('STICKER_VIDEO_MAX_DOWNLOAD_BYTES', env.STICKER_VIDEO_MAX_DOWNLOAD_BYTES, 30 * 1024 * 1024, 64 * 1024, 200 * 1024 * 1024, errors);
  const stickerVideoTimeoutMs = parseIntInRange('STICKER_VIDEO_TIMEOUT_MS', env.STICKER_VIDEO_TIMEOUT_MS, 90_000, 5_000, 600_000, errors);
  const stickerVideoNice = parseIntInRange('STICKER_VIDEO_NICE', env.STICKER_VIDEO_NICE, 15, 0, 19, errors);
  const stickerVideoMaxQueue = parseIntInRange('STICKER_VIDEO_MAX_QUEUE', env.STICKER_VIDEO_MAX_QUEUE, 3, 0, 50, errors);
  const whiteboardMaxImageBytes = parseIntInRange('WHITEBOARD_MAX_IMAGE_BYTES', env.WHITEBOARD_MAX_IMAGE_BYTES, 5 * 1024 * 1024, 1024, 50 * 1024 * 1024, errors);
  const whiteboardMaxImages = parseIntInRange('WHITEBOARD_MAX_IMAGES', env.WHITEBOARD_MAX_IMAGES, 200, 1, 10_000, errors);
  const ytDlpMaxConcurrent = parseIntInRange('YTDLP_MAX_CONCURRENT', env.YTDLP_MAX_CONCURRENT, 3, 1, 16, errors);
  const loginMaxFailuresPerIp = parseIntInRange('LOGIN_MAX_FAILURES_PER_IP', env.LOGIN_MAX_FAILURES_PER_IP, 20, 1, 10_000, errors);
  const loginMaxFailuresPerUser = parseIntInRange('LOGIN_MAX_FAILURES_PER_USER', env.LOGIN_MAX_FAILURES_PER_USER, 10, 1, 10_000, errors);
  const loginFailureWindowSec = parseIntInRange('LOGIN_FAILURE_WINDOW_SEC', env.LOGIN_FAILURE_WINDOW_SEC, 15 * 60, 10, 24 * 60 * 60, errors);
  const livekitTokenTtlSec = parseIntInRange('LIVEKIT_TOKEN_TTL_SEC', env.LIVEKIT_TOKEN_TTL_SEC, 15 * 60, 60, 6 * 60 * 60, errors);
  const wsMaxConnectionsPerUser = parseIntInRange('WS_MAX_CONNECTIONS_PER_USER', env.WS_MAX_CONNECTIONS_PER_USER, 16, 1, 1000, errors);
  const nekoLoginTtlSec = parseIntInRange('NEKO_LOGIN_TTL_SEC', env.NEKO_LOGIN_TTL_SEC, 60, 10, 3600, errors);
  const nekoInternalPort = parseIntInRange('NEKO_PUERTO_INTERNO', env.NEKO_PUERTO_INTERNO, 8080, 1, 65535, errors);
  const whiteboardMaxElements = parseIntInRange('WHITEBOARD_MAX_ELEMENTS', env.WHITEBOARD_MAX_ELEMENTS, 5000, 10, 100_000, errors);
  // Defaults sized for a 10–16 Mbps VPN uplink that also carries voice and screen share.
  const jellyfinMaxBitrate = parseIntInRange('JELLYFIN_MAX_BITRATE', env.JELLYFIN_MAX_BITRATE, 4_000_000, 500_000, 200_000_000, errors);
  const jellyfinTotalBitrate = parseIntInRange('JELLYFIN_TOTAL_BITRATE', env.JELLYFIN_TOTAL_BITRATE, 8_000_000, 500_000, 2_000_000_000, errors);
  const jellyfinUrl = nonEmpty(env.JELLYFIN_URL)?.replace(/\/+$/, '') ?? null;
  if (jellyfinUrl && !/^https?:\/\/[^/]+$/i.test(jellyfinUrl)) {
    errors.push(`JELLYFIN_URL must be an http(s) origin such as http://192.168.1.50:8096 (got "${jellyfinUrl}")`);
  }

  const backupKeepDaily = parseIntInRange('BACKUP_KEEP_DAILY', env.BACKUP_KEEP_DAILY, 7, 1, 365, errors);
  const backupKeepWeekly = parseIntInRange('BACKUP_KEEP_WEEKLY', env.BACKUP_KEEP_WEEKLY, 4, 0, 520, errors);
  const backupHour = parseIntInRange('BACKUP_HOUR', env.BACKUP_HOUR, 4, 0, 23, errors);
  const backupStartDelaySec = parseIntInRange('BACKUP_START_DELAY_SEC', env.BACKUP_START_DELAY_SEC, 120, 0, 86_400, errors);
  const backupChatFilesMaxMb = parseIntInRange('BACKUP_CHAT_FILES_MAX_MB', env.BACKUP_CHAT_FILES_MAX_MB, 2048, 0, 10_000_000, errors);
  const backupMinFreeMb = parseIntInRange('BACKUP_MIN_FREE_MB', env.BACKUP_MIN_FREE_MB, 1024, 0, 10_000_000, errors);

  const inviteBaseUrlEnv = nonEmpty(env.INVITE_BASE_URL)?.replace(/\/+$/, '') ?? null;
  if (inviteBaseUrlEnv && !/^https?:\/\/[^/]+$/i.test(inviteBaseUrlEnv)) {
    errors.push(`INVITE_BASE_URL must be an http(s) origin such as https://d2.example.com (got "${inviteBaseUrlEnv}")`);
  }
  const explicitOrigin = explicitPublicOrigin(env);
  if (explicitOrigin && !/^https?:\/\/[^/]+$/i.test(explicitOrigin)) {
    errors.push(`PUBLIC_ORIGIN must be an http(s) origin such as https://chat.example.com (got "${explicitOrigin}")`);
  }

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n - ${errors.join('\n - ')}`);
  }

  // The public origin first, then the direct addresses, which stay open for clients that have not moved yet.
  const siteOrigins = deriveSiteOrigins(env);
  const publicOrigin = explicitOrigin ? explicitOrigin.toLowerCase() : null;
  const allowedOrigins = nonEmpty(env.ALLOWED_ORIGINS)
    ? env.ALLOWED_ORIGINS!.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean)
    : [...new Set([...(publicOrigin ? [publicOrigin] : []), ...siteOrigins])];

  const livekitOrigin = siteOrigins[0] ?? publicOrigin;
  const livekitPublicUrl =
    nonEmpty(env.LIVEKIT_PUBLIC_URL) ?? (livekitOrigin ? `${livekitOrigin.replace(/^http/, 'ws')}/livekit` : null);

  let nekoPath = nonEmpty(env.NEKO_PATH) ?? '/neko/';
  if (!nekoPath.startsWith('/')) nekoPath = `/${nekoPath}`;
  if (!nekoPath.endsWith('/')) nekoPath = `${nekoPath}/`;

  return {
    port,
    host: nonEmpty(env.HOST) ?? '0.0.0.0',
    isProduction,
    dbPath: nonEmpty(env.DB_PATH) ?? './data/discord2.db',
    jwtSecret,
    sessionTtlSec,
    mobileSessionTtlSec,
    cookieSecure: parseBool(env.COOKIE_SECURE, isProduction),
    legacySessionCookie: parseBool(env.SESSION_COOKIE_LEGACY, true),
    inviteCode,
    inviteBaseUrl: inviteBaseUrlEnv ?? publicOrigin ?? siteOrigins[0] ?? null,
    publicOrigin,
    handoffBindCookie: parseBool(env.HANDOFF_BIND_COOKIE, true),
    adminUsername: nonEmpty(env.ADMIN_USERNAME),
    livekitApiKey,
    livekitApiSecret,
    livekitTokenTtlSec,
    livekitInternalUrl,
    livekitPublicUrl,
    nekoEnabled: parseBool(env.NEKO_ENABLED, true),
    push: {
      url: nonEmpty(env.NTFY_URL)?.replace(/\/+$/, '') ?? null,
      publicUrl: (nonEmpty(env.NTFY_PUBLIC_URL) ?? nonEmpty(env.NTFY_URL))?.replace(/\/+$/, '') ?? null,
      token: nonEmpty(env.NTFY_TOKEN) ?? null,
      topicPrefix: nonEmpty(env.NTFY_TOPIC_PREFIX) ?? 'd2_',
    },
    nekoPath,
    nekoPassword: nonEmpty(env.NEKO_PASSWORD),
    nekoAdminPassword: nonEmpty(env.NEKO_ADMIN_PASSWORD),
    nekoInternalUrl: (nonEmpty(env.NEKO_INTERNAL_URL) ?? `http://127.0.0.1:${nekoInternalPort}`).replace(/\/+$/, ''),
    allowedOrigins,
    wsMaxConnectionsPerUser,
    audioProxyEnabled: parseBool(env.AUDIO_PROXY_ENABLED, false),
    ytDlpPath: nonEmpty(env.YTDLP_PATH) ?? 'yt-dlp',
    audioProxyMaxConcurrent,
    ytSearchGapMs: parseIntInRange('YT_SEARCH_GAP_MS', env.YT_SEARCH_GAP_MS, 1000, 0, 60_000, errors),
    videoCacheDir: nonEmpty(env.VIDEO_CACHE_DIR) ?? join(tmpdir(), 'discord2-video-cache'),
    // Unset = the ring chosen for this server; set but empty = only the built-in ring tone.
    callRingUrl: env.CALL_RING_URL === undefined ? DEFAULT_CALL_RING_URL : nonEmpty(env.CALL_RING_URL),
    ringCacheDir: nonEmpty(env.RING_CACHE_DIR) ?? ringDirFor(nonEmpty(env.DB_PATH) ?? './data/discord2.db'),
    clientLogs: {
      enabled: parseBool(env.CLIENT_LOGS_ENABLED, true),
      dir: nonEmpty(env.CLIENT_LOGS_DIR) ?? dataDirFor(nonEmpty(env.DB_PATH) ?? './data/discord2.db', 'client-logs'),
      retentionDays: parseIntInRange('CLIENT_LOGS_RETENTION_DAYS', env.CLIENT_LOGS_RETENTION_DAYS, 14, 1, 365, errors),
      maxBytesPerDay:
        parseIntInRange('CLIENT_LOGS_MAX_MB_PER_DAY', env.CLIENT_LOGS_MAX_MB_PER_DAY, 50, 1, 10_000, errors) * 1024 * 1024,
    },
    ytdlpCookiesPath: nonEmpty(env.YTDLP_COOKIES_PATH),
    filesDir: nonEmpty(env.FILES_DIR) ?? '/data/files',
    maxFileBytes,
    userFilesQuotaBytes: parseIntInRange('USER_FILES_QUOTA_MB', env.USER_FILES_QUOTA_MB, 0, 0, 2 ** 30, errors) * 1024 * 1024,
    filesMinFreeBytes: parseIntInRange('FILES_MIN_FREE_MB', env.FILES_MIN_FREE_MB, 1024, 0, 2 ** 30, errors) * 1024 * 1024,
    stickerMaxZipBytes,
    stickerMaxCount,
    stickerMaxImageBytes,
    stickerMaxSoundBytes,
    stickerMaxSoundSec,
    stickerReactionCooldownMs,
    stickerPersonalMax,
    stickerPersonalCooldownMs,
    stickerCollectionsMax,
    stickerCollectionSizeMax,
    ffmpegPath: nonEmpty(env.FFMPEG_PATH) ?? 'ffmpeg',
    ffprobePath: nonEmpty(env.FFPROBE_PATH) ?? 'ffprobe',
    stickerVideoMaxSec,
    stickerVideoMaxUploadBytes,
    stickerVideoMaxDownloadBytes,
    stickerVideoTimeoutMs,
    stickerVideoNice,
    stickerVideoMaxQueue,
    whiteboardMaxImageBytes,
    whiteboardMaxImages,
    whiteboardMaxElements,
    ytDlpMaxConcurrent,
    loginMaxFailuresPerIp,
    loginMaxFailuresPerUser,
    loginFailureWindowSec,
    nekoLoginTtlSec,
    jellyfinUrl,
    jellyfinApiKey: nonEmpty(env.JELLYFIN_API_KEY),
    jellyfinUser: nonEmpty(env.JELLYFIN_USER),
    jellyfinMaxBitrate,
    jellyfinTotalBitrate,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    backup: {
      dir: nonEmpty(env.BACKUP_DIR),
      keepDaily: backupKeepDaily,
      keepWeekly: backupKeepWeekly,
      hour: backupHour,
      startDelayMs: backupStartDelaySec * 1000,
      chatFilesMaxBytes: backupChatFilesMaxMb * 1024 * 1024,
      minFreeBytes: backupMinFreeMb * 1024 * 1024,
    },
  };
}
