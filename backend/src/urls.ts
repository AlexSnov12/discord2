import { lookup } from 'node:dns/promises';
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
  if (lower.startsWith('64:ff9b:') || lower.startsWith('2002:') || lower.startsWith('2001:db8:')) return true; // NAT64, 6to4, docs
  if (/^::[0-9a-f.:]*$/.test(lower)) return true; // IPv4-compatible (deprecated) addresses
  return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
}

function normalizedHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/** True for an IP address that is not loopback/private/link-local/CGNAT/multicast/reserved. */
export function isPublicIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return !isPrivateIPv4(ip);
  if (version === 6) return !isPrivateIPv6(ip);
  return false;
}

/**
 * Stricter check for URLs the *server* will fetch (audio relay): rejects
 * loopback/private/link-local IP literals, `localhost` and single-label
 * hostnames such as Docker service names (`backend`, `gluetun`, `livekit`).
 *
 * This only looks at the URL text; `isSafeServerFetchUrl` also resolves the name.
 */
export function isPublicFetchUrl(url: URL): boolean {
  const host = normalizedHost(url);
  const ipVersion = isIP(host);
  if (ipVersion !== 0) return isPublicIp(host);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  return host.includes('.');
}

/**
 * Media sites whose DNS is run by the site itself (no user can point a subdomain at a private
 * address), so their links skip the DNS check. Everything else is resolved first.
 */
const TRUSTED_MEDIA_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'soundcloud.com',
  'twitch.tv',
  'tiktok.com',
  'vimeo.com',
  'dailymotion.com',
  'bandcamp.com',
];

function isTrustedMediaHost(host: string): boolean {
  return TRUSTED_MEDIA_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** DNS used by `isSafeServerFetchUrl` (an object so tests can replace `lookup`). */
export const dnsResolver = {
  async lookup(host: string): Promise<string[]> {
    const records = await lookup(host, { all: true, verbatim: true });
    return records.map((r) => r.address);
  },
};

/**
 * Check for URLs handed to a server-side fetcher (yt-dlp): `isPublicFetchUrl`, and the host
 * name must resolve only to public addresses (a name that resolves to 10.x, 127.x, the
 * Docker network… is refused, as is one that does not resolve). Pair it with yt-dlp's
 * `--use-extractors default,-generic` (see `ytdlp.ts`) so redirects to arbitrary pages are
 * not followed either.
 */
export async function isSafeServerFetchUrl(url: URL): Promise<boolean> {
  if (!isPublicFetchUrl(url)) return false;
  const host = normalizedHost(url);
  if (isIP(host) !== 0 || isTrustedMediaHost(host)) return true;
  try {
    const addresses = await dnsResolver.lookup(host);
    return addresses.length > 0 && addresses.every(isPublicIp);
  } catch {
    return false;
  }
}

/**
 * Links for the shared playlist, which every listener's browser loads (`<audio>`/`<video>` with the URL as is):
 * `validateMediaUrl`, plus a public host (no IP of a private range, no `localhost`, no single-label LAN name: one
 * member must not make everyone's browser poke their own home network) and `https:` (plain `http:` only for the
 * known media sites, whose players/yt-dlp take the link, not the browser).
 */
export function validateSharedMediaUrl(rawUrl: unknown): URL | null {
  const url = validateMediaUrl(rawUrl);
  if (!url || !isPublicFetchUrl(url)) return null;
  if (url.protocol === 'https:' || isTrustedMediaHost(normalizedHost(url))) return url;
  return null;
}

/** A thumbnail other browsers will load: https and a public host (see `validateSharedMediaUrl`). */
export function isSafeThumbnailUrl(raw: unknown): boolean {
  const url = validateMediaUrl(raw);
  return url !== null && url.protocol === 'https:' && isPublicFetchUrl(url);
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
