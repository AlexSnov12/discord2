export type SpotifyErrorCode = 'invalid_url' | 'private_or_missing' | 'format_changed' | 'unavailable' | 'too_large' | 'empty';

export class SpotifyError extends Error {
  constructor(
    public code: SpotifyErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface SpotifyTrack {
  artist: string;
  title: string;
  durationSec: number | null;
}

export interface SpotifyList {
  kind: 'playlist' | 'album';
  id: string;
  name: string;
  sourceUrl: string;
  tracks: SpotifyTrack[];
}

export const MAX_SPOTIFY_TRACKS = 300;
const MAX_HTML_BYTES = 3 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/**
 * Accepts only `open.spotify.com/(intl-xx/)?(embed/)?(playlist|album)/ID`.
 * The embed URL fetched later is always rebuilt from the id, so the user's
 * string never reaches `fetch` (no SSRF, no open redirect).
 */
export function parseSpotifyUrl(raw: unknown): { kind: 'playlist' | 'album'; id: string } | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.hostname.toLowerCase() !== 'open.spotify.com' || url.username || url.password) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] && /^intl-[a-z-]+$/i.test(parts[0])) parts.shift();
  if (parts[0] === 'embed') parts.shift();
  const [kind, id] = parts;
  if ((kind !== 'playlist' && kind !== 'album') || !id || !SPOTIFY_ID.test(id)) return null;
  return { kind, id };
}

interface EmbedTrack {
  title?: unknown;
  subtitle?: unknown;
  duration?: unknown;
}

/** Extracts name and tracks from the Next.js data embedded in the public embed page. */
export function parseEmbedHtml(html: string): { name: string; tracks: SpotifyTrack[] } {
  const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw new SpotifyError('format_changed', 'Spotify ha cambiado el formato de su página embebida: no se pudo leer la lista.');
  let data: any;
  try {
    data = JSON.parse(m[1]!);
  } catch {
    throw new SpotifyError('format_changed', 'Spotify ha cambiado el formato de su página embebida: no se pudo leer la lista.');
  }
  const entity = data?.props?.pageProps?.state?.data?.entity;
  if (!entity || typeof entity !== 'object') {
    // Private lists and unknown ids render the embed shell without an entity.
    throw new SpotifyError('private_or_missing', 'La lista es privada o no existe. Hazla pública en Spotify o usa «Pegar lista».');
  }
  if (!Array.isArray(entity.trackList)) {
    throw new SpotifyError('format_changed', 'Spotify ha cambiado el formato de su página embebida: no se encontraron pistas.');
  }
  const tracks: SpotifyTrack[] = [];
  for (const t of entity.trackList as EmbedTrack[]) {
    if (typeof t?.title !== 'string' || !t.title.trim()) continue;
    tracks.push({
      title: t.title.trim().slice(0, 200),
      artist: typeof t.subtitle === 'string' ? t.subtitle.replace(/ /g, ' ').trim().slice(0, 200) : '',
      durationSec: typeof t.duration === 'number' && t.duration > 0 ? Math.round(t.duration / 1000) : null,
    });
    if (tracks.length >= MAX_SPOTIFY_TRACKS) break;
  }
  if (tracks.length === 0) throw new SpotifyError('empty', 'La lista no tiene pistas legibles.');
  const name = typeof entity.name === 'string' && entity.name.trim() ? entity.name.trim().slice(0, 120) : 'Lista de Spotify';
  return { name, tracks };
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_HTML_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SpotifyError('too_large', 'La respuesta de Spotify es demasiado grande.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const cache = new Map<string, { at: number; value: SpotifyList }>();
export function clearSpotifyCache(): void {
  cache.clear();
}

/** Reads a public Spotify playlist/album through its embed page (usually ≤ ~100 tracks). */
export async function fetchSpotifyList(rawUrl: unknown, opts: { force?: boolean } = {}): Promise<SpotifyList> {
  const parsed = parseSpotifyUrl(rawUrl);
  if (!parsed) throw new SpotifyError('invalid_url', 'Enlace de Spotify no válido (solo listas y álbumes de open.spotify.com).');
  const embedUrl = `https://open.spotify.com/embed/${parsed.kind}/${parsed.id}`;
  const hit = cache.get(embedUrl);
  if (!opts.force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let res: Response;
  try {
    res = await fetch(embedUrl, {
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Discord2/1.0)', accept: 'text/html' },
    });
  } catch {
    throw new SpotifyError('unavailable', 'No se pudo contactar con Spotify.');
  }
  if (res.status === 404 || res.status === 403) {
    throw new SpotifyError('private_or_missing', 'La lista es privada o no existe. Hazla pública en Spotify o usa «Pegar lista».');
  }
  if (!res.ok) throw new SpotifyError('unavailable', `Spotify respondió con el estado ${res.status}.`);
  let html: string;
  try {
    html = await readCapped(res);
  } catch (err) {
    if (err instanceof SpotifyError) throw err;
    throw new SpotifyError('unavailable', 'La conexión con Spotify se interrumpió.');
  }
  const { name, tracks } = parseEmbedHtml(html);
  const value: SpotifyList = { kind: parsed.kind, id: parsed.id, name, sourceUrl: `https://open.spotify.com/${parsed.kind}/${parsed.id}`, tracks };
  cache.set(embedUrl, { at: Date.now(), value });
  return value;
}
