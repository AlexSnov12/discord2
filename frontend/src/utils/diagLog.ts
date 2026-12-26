import { isAndroidShell } from './androidShell.js';
import { getDesktopApi } from './nativeBridge.js';

/**
 * Registros técnicos de diagnóstico (llamadas, pantalla, conexión, actualizaciones) que la app envía a su propio
 * servidor para entender por qué algo falla (backend/src/clientLogs.ts, docs/registros-diagnostico.md).
 *
 * Solo datos técnicos: estados, tiempos, códigos de error, calidad de red, códecs, resoluciones. Nunca mensajes,
 * audio, video, nombres de archivo, contraseñas, tokens ni direcciones IP. Lo que se apunte pasa además por
 * `scrubText` aquí y por el saneado del servidor.
 *
 * Los eventos se guardan en una cola (como mucho QUEUE_MAX) y se envían cada `flushSec` segundos, enseguida tras
 * un error, y al ocultar o cerrar la página. Si el servidor los tiene desactivados (404) o no hay sesión (401), la
 * cola se vacía y se deja de enviar hasta que se recarga la página o se vuelve a entrar.
 */

export type DiagArea = 'voz' | 'pantalla' | 'camara' | 'audio' | 'conexion' | 'actualizacion' | 'app' | 'cine' | 'neko' | 'chat';
export type DiagLevel = 'info' | 'warn' | 'error';
export type DiagFields = Record<string, string | number | boolean | null | undefined>;

interface DiagEvent {
  t: number;
  lvl: DiagLevel;
  area: DiagArea;
  ev: string;
  d?: Record<string, string | number | boolean | null>;
}

export const QUEUE_MAX = 500;
const BATCH_MAX = 200;
const ERROR_FLUSH_DELAY_MS = 2000;
const DEFAULT_FLUSH_SEC = 30;

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#'"]+)[^\s'"]*/gi;
const LONG_TOKEN = /\b[A-Za-z0-9+/_-]{32,}={0,2}/g;

/** Primer saneado en el propio cliente (el servidor repite uno más completo). */
export function scrubText(raw: string, max = 300): string {
  const text = raw
    .replace(URL_RE, (_m, scheme: string, host: string) => `${scheme}${host.replace(/^[^@]*@/, '')}/…`)
    .replace(EMAIL, '[email]')
    .replace(IPV4, '[ip]')
    .replace(LONG_TOKEN, '[token]');
  return [...text].slice(0, max).join('');
}

/** Nombre y texto de un error, saneados (sin pila: la pila va aparte y recortada en `errorFields`). */
export function errorText(err: unknown): string {
  if (err instanceof Error) return scrubText(`${err.name}: ${err.message}`);
  if (typeof err === 'string') return scrubText(err);
  try {
    return scrubText(JSON.stringify(err) ?? String(err));
  } catch {
    return 'error';
  }
}

/** `{ err, stack }` de un error: la pila con solo el nombre de cada archivo y las 5 primeras líneas. */
export function errorFields(err: unknown): DiagFields {
  const stack =
    err instanceof Error && typeof err.stack === 'string'
      ? err.stack
          .split('\n')
          .slice(1, 6)
          .map((l) => l.trim().replace(/\(?[a-z]+:\/\/[^\s)]*\/([^/\s)]+)\)?/gi, '$1').replace(/^at /, ''))
          .join(' | ')
      : undefined;
  return { err: errorText(err), stack: stack ? scrubText(stack, 300) : undefined };
}

export function detectPlatform(): string {
  if (typeof window === 'undefined') return 'desconocido';
  if (isAndroidShell()) return 'android';
  const desktop = getDesktopApi();
  if (desktop) {
    if (desktop.platform === 'win32') return 'desktop-windows';
    if (desktop.platform === 'linux') return 'desktop-linux';
    if (desktop.platform === 'darwin') return 'desktop-mac';
  }
  return 'web';
}

function detectVersion(ua: string): string | null {
  return /\b(?:Discord2Android|discord2-desktop|Discord2)\/([\w.+-]{1,32})/.exec(ua)?.[1] ?? null;
}

function detectOs(ua: string): string | null {
  const android = /Android \d+(?:\.\d+)?/.exec(ua)?.[0];
  if (android) return android;
  if (/Windows NT 10/.test(ua)) return 'Windows 10/11';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Linux/.test(ua)) return 'Linux';
  return null;
}

function cleanFields(fields?: DiagFields): DiagEvent['d'] | undefined {
  if (!fields) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  let any = false;
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    out[k] = typeof v === 'string' ? scrubText(v) : typeof v === 'number' && !Number.isFinite(v) ? null : v;
    any = true;
  }
  return any ? out : undefined;
}

export interface DiagLoggerOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  userAgent?: string;
  platform?: string;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export class DiagLogger {
  private queue: DiagEvent[] = [];
  private stopped = false;
  private sending = false;
  private flushSec = DEFAULT_FLUSH_SEC;
  private timer: unknown = null;
  private errorTimer: unknown = null;
  private dropped = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly client: { platform: string; version: string | null; os: string | null };
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(opts: DiagLoggerOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.now = opts.now ?? (() => Date.now());
    const ua = opts.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent);
    this.client = { platform: opts.platform ?? detectPlatform(), version: detectVersion(ua), os: detectOs(ua) };
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  }

  get pending(): number {
    return this.queue.length;
  }

  get active(): boolean {
    return !this.stopped;
  }

  /** Apunta un evento. Nunca lanza: un fallo del registro no puede romper la app. */
  log(area: DiagArea, ev: string, fields?: DiagFields, lvl: DiagLevel = 'info'): void {
    if (this.stopped) return;
    try {
      if (this.queue.length >= QUEUE_MAX) {
        this.queue.shift();
        this.dropped += 1;
      }
      const d = cleanFields(fields);
      this.queue.push(d ? { t: this.now(), lvl, area, ev, d } : { t: this.now(), lvl, area, ev });
      if (lvl === 'error') this.scheduleErrorFlush();
      else this.scheduleFlush();
    } catch {
      // nada
    }
  }

  /** Vuelve a enviar tras entrar de nuevo (un 401 lo había parado). */
  resume(): void {
    this.stopped = false;
  }

  private scheduleFlush(): void {
    if (this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, this.flushSec * 1000);
  }

  private scheduleErrorFlush(): void {
    if (this.errorTimer !== null) return;
    this.errorTimer = this.setTimer(() => {
      this.errorTimer = null;
      void this.flush();
    }, ERROR_FLUSH_DELAY_MS);
  }

  /** Envía lo pendiente. `keepalive` para el envío al cerrar la página. */
  async flush({ keepalive = false }: { keepalive?: boolean } = {}): Promise<void> {
    if (this.stopped || this.sending || this.queue.length === 0) return;
    this.sending = true;
    const batch = this.queue.splice(0, BATCH_MAX);
    if (this.dropped > 0) {
      batch.push({ t: this.now(), lvl: 'warn', area: 'app', ev: 'diag_dropped', d: { count: this.dropped } });
      this.dropped = 0;
    }
    try {
      const res = await this.fetchImpl('/api/client-logs', {
        method: 'POST',
        credentials: 'include',
        keepalive,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client: this.client, events: batch }),
      });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        // Sin sesión o desactivado en este servidor: no se guarda nada más.
        this.stopped = true;
        this.queue = [];
      } else if (!res.ok && res.status >= 500) {
        this.requeue(batch);
      }
    } catch {
      this.requeue(batch);
    } finally {
      this.sending = false;
    }
    if (!this.stopped && this.queue.length > 0 && !keepalive) this.scheduleFlush();
  }

  private requeue(batch: DiagEvent[]): void {
    const room = QUEUE_MAX - this.queue.length;
    if (room <= 0) return;
    this.queue.unshift(...batch.slice(-room));
  }

  /** Lee la configuración del servidor (cada cuánto enviar; si está desactivado, para). */
  async configure(): Promise<void> {
    try {
      const res = await this.fetchImpl('/api/client-logs/config', { credentials: 'include' });
      if (res.status === 404) {
        // Servidor sin esta función (versión vieja): no se envía nada.
        this.stopped = true;
        this.queue = [];
        return;
      }
      if (!res.ok) return;
      const cfg = (await res.json()) as { enabled?: boolean; flushSec?: number };
      if (cfg.enabled === false) {
        this.stopped = true;
        this.queue = [];
      }
      if (typeof cfg.flushSec === 'number' && cfg.flushSec >= 5 && cfg.flushSec <= 600) this.flushSec = cfg.flushSec;
    } catch {
      // se queda con los valores por defecto
    }
  }
}

export const diagLogger = new DiagLogger();

/** Atajo: `diag('voz', 'joined', { ms: 820 })`. */
export function diag(area: DiagArea, ev: string, fields?: DiagFields, lvl: DiagLevel = 'info'): void {
  diagLogger.log(area, ev, fields, lvl);
}

let installed = false;

/**
 * Una vez por página: errores sin capturar, envío al ocultar o cerrar y conexión del navegador.
 * Se llama cuando hay sesión.
 */
export function installDiagLogging(win: Window = window): void {
  diagLogger.resume();
  if (installed) return;
  installed = true;
  void diagLogger.configure();
  diag('app', 'session_start', {
    lang: typeof navigator !== 'undefined' ? navigator.language : undefined,
    cores: typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined,
  });
  win.addEventListener('error', (e: ErrorEvent) => {
    const file = typeof e.filename === 'string' ? e.filename.split(/[/?#]/).filter(Boolean).pop() : undefined;
    diag('app', 'js_error', { ...errorFields(e.error ?? e.message), file, line: e.lineno, col: e.colno }, 'error');
  });
  win.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
    diag('app', 'unhandled_rejection', errorFields(e.reason), 'error');
  });
  win.addEventListener('online', () => diag('conexion', 'browser_online'));
  win.addEventListener('offline', () => diag('conexion', 'browser_offline', undefined, 'warn'));
  // Escritorio: lo que apunta el cascarón (actualizaciones) llega por aquí y sale con esta sesión.
  getDesktopApi()?.onDiagEvent?.((raw) => {
    const e = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!e || typeof e.area !== 'string' || typeof e.ev !== 'string') return;
    const lvl = e.lvl === 'warn' || e.lvl === 'error' ? e.lvl : 'info';
    const d = e.d && typeof e.d === 'object' ? (e.d as DiagFields) : undefined;
    diag(e.area as DiagArea, e.ev, d, lvl);
  });
  const flushNow = () => void diagLogger.flush({ keepalive: true });
  win.addEventListener('pagehide', flushNow);
  win.document?.addEventListener('visibilitychange', () => {
    if (win.document.visibilityState === 'hidden') flushNow();
  });
}
