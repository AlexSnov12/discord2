import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Technical logs the apps (web, desktop, Android) send so failures in calls, screen share, connection or
 * updates can be diagnosed afterwards. What they may carry is closed:
 *  - an area from AREAS, an event name, a level and up to MAX_FIELDS small fields (numbers, booleans, short text);
 *  - never messages, audio, video, file names, passwords, tokens, e-mails or IP addresses: fields whose name
 *    looks like one are dropped, and the text that is kept is scrubbed of IPs, e-mails, URLs' paths and
 *    queries and anything shaped like a token (`sanitizeText`).
 * The server stores them as JSON lines, one file per UTC day (`YYYY-MM-DD.jsonl`), deletes days past the
 * retention and stops taking more once a day reaches its size cap. See docs/registros-diagnostico.md.
 */

export const AREAS = [
  'voz',
  'pantalla',
  'camara',
  'audio',
  'conexion',
  'actualizacion',
  'app',
  'cine',
  'neko',
  'chat',
  /** Events LiveKit reports about the calls (routes/livekitWebhook.ts), not sent by an app. */
  'servidor',
] as const;
export type Area = (typeof AREAS)[number];
export const LEVELS = ['info', 'warn', 'error'] as const;
export type Level = (typeof LEVELS)[number];

export const MAX_EVENTS_PER_BATCH = 200;
export const MAX_BATCH_BYTES = 64 * 1024;
export const MAX_FIELDS = 24;
export const MAX_TEXT = 300;
/** Events one user may send per window before the rest are dropped (a loop in a client must not fill the disk). */
export const USER_EVENTS_PER_WINDOW = 1200;
export const USER_WINDOW_MS = 10 * 60 * 1000;

const EVENT_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** Field names that could carry a secret or personal data: dropped whatever their value. */
const SENSITIVE_FIELD = /pass|secret|token|cookie|auth|session|email|mail|phone|sdp|address|location|content|text|message$|body|filename|path$/i;
/** `ip`, `relay_ip`, `remoteIp`, `ipv4`… (case-sensitive so `skip` or `zip` stay). */
const IP_FIELD = /^(ip|IP)(addr|Addr|v4|V4|v6|V6)?$|_(ip|IP)(addr|v4|v6)?$|[a-z0-9](Ip|IP)(Addr|V4|V6)?$/;
/** Short codes kept as they are (fields named like these never need scrubbing). */
const PLATFORMS = new Set(['web', 'desktop-windows', 'desktop-linux', 'desktop-mac', 'android', 'servidor', 'desconocido']);

export interface ClientInfo {
  platform: string;
  version: string | null;
  os: string | null;
}

export interface CleanEvent {
  t: number;
  lvl: Level;
  area: Area;
  ev: string;
  d?: Record<string, string | number | boolean | null>;
}

export interface StoredLine extends CleanEvent {
  /** When the server received it. */
  rt: number;
  /** User id (the admin already knows who uses the server; needed to follow one person's failures). */
  u: number;
  cli: ClientInfo;
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const IPV6 = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}\b|\b[0-9a-f]{1,4}::(?:[0-9a-f]{1,4}:?){0,6}\b/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#'"]+)[^\s'"]*/gi;
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g;
/** Long runs of hex/base64: keys, tokens, hashes, device ids. */
const LONG_TOKEN = /\b[A-Za-z0-9+/_-]{32,}={0,2}/g;
/** Home folders in stack traces or error texts carry the user's account name. */
const HOME_PATH = /(\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^\s/\\]+/g;

/** Text with no IPs, e-mails, URL paths or queries, tokens or account names, cut to MAX_TEXT. */
export function sanitizeText(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let text = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  text = text
    .replace(JWT, '[token]')
    .replace(URL_RE, (_m, scheme: string, host: string) => `${scheme}${host.replace(/^[^@]*@/, '')}/…`)
    .replace(EMAIL, '[email]')
    .replace(IPV4, '[ip]')
    .replace(IPV6, (m) => (m.includes('::') || m.split(':').length > 3 ? '[ip]' : m))
    .replace(HOME_PATH, '$1[usuario]')
    .replace(LONG_TOKEN, '[token]');
  return [...text].slice(0, MAX_TEXT).join('');
}

function cleanValue(value: unknown): string | number | boolean | null | undefined {
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
  if (typeof value === 'string') return sanitizeText(value);
  return undefined;
}

function cleanFields(raw: unknown): CleanEvent['d'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  let n = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= MAX_FIELDS) break;
    if (!FIELD_NAME.test(key) || SENSITIVE_FIELD.test(key) || IP_FIELD.test(key)) continue;
    const clean = cleanValue(value);
    if (clean === undefined) continue;
    out[key] = clean;
    n += 1;
  }
  return n > 0 ? out : undefined;
}

/** One event as the client sent it, or null when it does not fit the schema. */
export function cleanEvent(raw: unknown, now: number): CleanEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const area = typeof e.area === 'string' && (AREAS as readonly string[]).includes(e.area) ? (e.area as Area) : null;
  const ev = typeof e.ev === 'string' && EVENT_NAME.test(e.ev) ? e.ev : null;
  if (!area || !ev) return null;
  const lvl = typeof e.lvl === 'string' && (LEVELS as readonly string[]).includes(e.lvl) ? (e.lvl as Level) : 'info';
  // A client clock far off (or a forged time) is replaced by the server's.
  const t = typeof e.t === 'number' && Number.isFinite(e.t) && Math.abs(e.t - now) < 7 * 24 * 3600 * 1000 ? Math.round(e.t) : now;
  const d = cleanFields(e.d);
  return d ? { t, lvl, area, ev, d } : { t, lvl, area, ev };
}

export function cleanClient(raw: unknown): ClientInfo {
  const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const platform = typeof c.platform === 'string' && PLATFORMS.has(c.platform) ? c.platform : 'desconocido';
  const version = typeof c.version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(c.version) ? c.version : null;
  const os = typeof c.os === 'string' && c.os.trim() ? sanitizeText(c.os).slice(0, 60) : null;
  return { platform, version, os };
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Stores the batches in day files, with retention, a daily size cap and a per-user rate limit. */
export class ClientLogStore {
  private readonly perUser = new Map<number, { windowStart: number; count: number }>();
  private readonly dayBytes = new Map<string, number>();
  private lastPrunedDay = '';
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly opts: { dir: string; retentionDays: number; maxBytesPerDay: number },
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** How many of `wanted` events this user may still send in the current window. */
  private allowance(userId: number, wanted: number): number {
    const now = this.now();
    let entry = this.perUser.get(userId);
    if (!entry || now - entry.windowStart >= USER_WINDOW_MS) {
      entry = { windowStart: now, count: 0 };
      this.perUser.set(userId, entry);
    }
    const allowed = Math.max(0, Math.min(wanted, USER_EVENTS_PER_WINDOW - entry.count));
    entry.count += allowed;
    return allowed;
  }

  /**
   * Keeps what fits of a batch. Returns how many events were stored and how many were dropped
   * (invalid, over the user's rate or over the day's cap).
   */
  async add(userId: number, body: unknown): Promise<{ stored: number; dropped: number }> {
    const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    const rawEvents = Array.isArray(b.events) ? b.events.slice(0, MAX_EVENTS_PER_BATCH) : [];
    const sent = Array.isArray(b.events) ? b.events.length : 0;
    const now = this.now();
    const cli = cleanClient(b.client);
    const events = rawEvents.map((e) => cleanEvent(e, now)).filter((e): e is CleanEvent => e !== null);
    const allowed = this.allowance(userId, events.length);
    const lines = events.slice(0, allowed).map((e) => JSON.stringify({ ...e, rt: now, u: userId, cli } satisfies StoredLine));
    const stored = lines.length === 0 ? 0 : await this.serial(() => this.write(now, lines));
    return { stored, dropped: sent - stored };
  }

  /** One write at a time, so the day's size count stays right. */
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async write(now: number, lines: string[]): Promise<number> {
    this.ready ??= mkdir(this.opts.dir, { recursive: true, mode: 0o700 }).then(() => undefined);
    await this.ready;
    const day = dayOf(now);
    if (day !== this.lastPrunedDay) {
      this.lastPrunedDay = day;
      await this.prune(now);
    }
    const file = join(this.opts.dir, `${day}.jsonl`);
    let used = this.dayBytes.get(day);
    if (used === undefined) {
      used = await stat(file).then((s) => s.size).catch(() => 0);
    }
    const keep: string[] = [];
    for (const line of lines) {
      const size = Buffer.byteLength(line) + 1;
      if (used + size > this.opts.maxBytesPerDay) break;
      used += size;
      keep.push(line);
    }
    this.dayBytes.clear();
    this.dayBytes.set(day, used);
    if (keep.length > 0) await appendFile(file, `${keep.join('\n')}\n`, { mode: 0o600 });
    return keep.length;
  }

  /** Deletes day files older than the retention. */
  async prune(now = this.now()): Promise<string[]> {
    const oldest = dayOf(now - (this.opts.retentionDays - 1) * 24 * 3600 * 1000);
    const names = await readdir(this.opts.dir).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names) {
      const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (m?.[1] && m[1] < oldest) {
        await unlink(join(this.opts.dir, name)).catch(() => undefined);
        removed.push(name);
      }
    }
    return removed;
  }
}
