import { isIP } from 'node:net';

const MAX_URL_LENGTH = 2048;

/**
 * Parses a user-supplied media URL. Only `http:` / `https:` URLs without
 * embedded credentials are accepted (rejects `javascript:`, `file:`, `data:`…).
 */
export function validateMediaUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return url;
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
];

function isPrivateIPv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]!);
  if (lower.startsWith('::ffff:')) return true; // hex-form mapped address; be conservative
  return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
}

/**
 * Stricter check for URLs the *server* will fetch (audio relay): rejects
 * loopback/private/link-local IP literals, `localhost` and single-label
 * hostnames such as Docker service names (`backend`, `gluetun`, `livekit`).
 *
 * Note: this does not protect against DNS names that resolve to private IPs.
 */
export function isPublicFetchUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const ipVersion = isIP(host);
  if (ipVersion === 4) return !isPrivateIPv4(host);
  if (ipVersion === 6) return !isPrivateIPv6(host);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  return host.includes('.');
}

const TIKTOK_HOSTS = ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'];

/** True for tiktok.com and its subdomains (www, m, vm, vt…), the only hosts the video relay may fetch. */
export function isTikTokUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return TIKTOK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
]);
const PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{10,64}$/;

/**
 * Returns the `list=` id of a YouTube playlist link, or null. Auto-generated
 * mixes (`RD…`, infinite) and private lists (`WL`, `LL`) cannot be imported.
 */
export function extractYouTubePlaylistId(url: URL): string | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!YOUTUBE_HOSTS.has(url.hostname.toLowerCase())) return null;
  const id = url.searchParams.get('list');
  if (!id || !PLAYLIST_ID_PATTERN.test(id)) return null;
  if (id.startsWith('RD')) return null;
  return id;
}

/** Canonical 11-char id of a single YouTube video link (watch, youtu.be, shorts, embed), or null. */
export function youTubeVideoId(raw: unknown): string | null {
  const url = validateMediaUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const ok = /^[A-Za-z0-9_-]{11}$/;
  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
    return ok.test(id) ? id : null;
  }
  if (!YOUTUBE_HOSTS.has(host)) return null;
  const v = url.searchParams.get('v');
  if (v && ok.test(v)) return v;
  const [kind, id] = url.pathname.split('/').filter(Boolean);
  return (kind === 'shorts' || kind === 'embed' || kind === 'live') && id && ok.test(id) ? id : null;
}
