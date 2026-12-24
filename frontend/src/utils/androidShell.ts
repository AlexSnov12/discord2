import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Puente con el cascarón Android (Capacitor, `mobile/`). La web se carga desde el servidor y Capacitor le
 * inyecta `window.Capacitor`; los plugins nativos se usan por `Capacitor.Plugins.<Nombre>` (no se empaqueta
 * `@capacitor/core`). En el navegador y en el escritorio nada de esto existe y todo es un no-op.
 *
 * Plugins (Java, `mobile/android/app/src/main/java/...`):
 *  - `Call`: servicio en primer plano mientras hay voz (micro y audio con la pantalla apagada) y eventos
 *    `audioFocus` ({state}) y `hangup` (botón «Colgar» de la notificación).
 *  - `Shell`: `minimize()`, `getServer()`, `resetServer()` y `setServer({url, next})` (cambio de dirección, ver
 *    utils/serverMove.ts; `next` desde el cascarón 2.13).
 *  - `App` (@capacitor/app): evento `backButton`.
 *  - `Push`: suscripción a los avisos por ntfy. `configure({server, topic})` con lo que da `POST /api/push/devices`,
 *    `clear()`, `status()`, `requestPermissions()` (notificaciones) y `requestBatteryExemption()`. Cascarón 2.12+:
 *    evento `open` ({channelId, join}) al tocar un aviso y `clearChannel({channelId})` para borrar los de un canal.
 */

interface PluginListenerHandle {
  remove: () => Promise<void> | void;
}

/**
 * Lo que devuelve `addListener`: con `@capacitor/core` es una promesa; con el puente que Capacitor inyecta en la
 * web remota (nuestro caso) es el objeto `{ remove }` directamente. Se aceptan los dos.
 */
type ListenerResult = PluginListenerHandle | Promise<PluginListenerHandle>;

/**
 * Registra un oyente de un plugin sin que un fallo del puente pueda romper la web: entrega el `remove` (o
 * nada si falló) a `onHandle`.
 */
function listen(register: () => ListenerResult, onHandle: (h: PluginListenerHandle) => void = () => undefined): void {
  try {
    void Promise.resolve(register()).then(
      (h) => h && onHandle(h),
      () => undefined,
    );
  } catch {
    // Puente sin el plugin o de otra versión: la web sigue funcionando sin él.
  }
}

/** Llama a un método de un plugin ignorando sus errores (síncronos o de la promesa). */
function safeCall(fn: () => Promise<unknown> | unknown): void {
  try {
    void Promise.resolve(fn()).catch(() => undefined);
  } catch {
    // ignorado: igual que arriba
  }
}

/** Salida de audio de la llamada en Android (A6). */
export type AndroidAudioRoute = 'speaker' | 'earpiece' | 'wired' | 'bluetooth';

export interface AndroidRoutesInfo {
  routes: AndroidAudioRoute[];
  current: AndroidAudioRoute | null;
  bluetoothPermission: 'granted' | 'denied' | 'prompt';
}

interface CallPlugin {
  start(options: { title: string; text: string }): Promise<void>;
  stop(): Promise<void>;
  /** Cascarón 2.12+: lo que sigue puede faltar en apps más viejas. */
  setMuted?(options: { muted: boolean }): Promise<void>;
  routes?(): Promise<AndroidRoutesInfo>;
  setRoute?(options: { route: AndroidAudioRoute }): Promise<AndroidRoutesInfo>;
  requestBluetooth?(): Promise<AndroidRoutesInfo>;
  addListener(event: 'audioFocus', cb: (e: { state: string }) => void): ListenerResult;
  addListener(event: 'hangup', cb: () => void): ListenerResult;
  addListener(event: 'muteToggle', cb: () => void): ListenerResult;
  addListener(event: 'routes', cb: (e: AndroidRoutesInfo) => void): ListenerResult;
}

interface ShellPlugin {
  minimize(): Promise<void>;
}

interface AppPlugin {
  addListener(event: 'backButton', cb: (e: { canGoBack: boolean }) => void): ListenerResult;
}

interface PushPlugin {
  configure(options: { server: string; topic: string }): Promise<{ running?: boolean }>;
  clear(): Promise<void>;
  status(): Promise<{ configured?: boolean; notifications?: boolean; batteryExempt?: boolean }>;
  requestPermissions(): Promise<unknown>;
  requestBatteryExemption(): Promise<void>;
  /** Cascarón 2.12+. */
  clearChannel?(options: { channelId: number }): Promise<void>;
  addListener?(event: 'open', cb: (e: { channelId?: unknown; join?: unknown }) => void): ListenerResult;
}

interface CapacitorGlobal {
  getPlatform?: () => string;
  Plugins?: { Call?: CallPlugin; Shell?: ShellPlugin; App?: AppPlugin; Push?: PushPlugin };
}

function capacitor(): CapacitorGlobal | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
  return cap && cap.getPlatform?.() === 'android' ? cap : null;
}

/** True dentro de la app Android (cascarón Capacitor con su plugin de llamada). */
export function isAndroidShell(): boolean {
  return Boolean(capacitor()?.Plugins?.Call);
}

/**
 * Cabecera con la que la app Android se identifica al entrar o registrarse (`X-Discord2-Client: android/<versión>`),
 * además de la marca del User-Agent. El backend da a esas sesiones la duración del móvil. No es una barrera de
 * seguridad: solo alarga la sesión de quien ya puso su propia contraseña (ver backend/src/auth.ts).
 */
export function androidClientHeaders(): Record<string, string> {
  if (!isAndroidShell()) return {};
  const version = /\bDiscord2Android\/([\w.+-]{1,32})/.exec(typeof navigator === 'undefined' ? '' : navigator.userAgent)?.[1] ?? '0';
  return { 'X-Discord2-Client': `android/${version}` };
}

/** Estado del foco de audio que manda el plugin: `gain`, `loss`, `loss_transient`, `duck`, `denied`. */
export type AudioFocusState = string;

/** ¿Hay que silenciar la sala con este cambio de foco? (otra app o una llamada de teléfono lo tomó). */
export function focusLost(state: AudioFocusState): boolean {
  return state === 'loss' || state === 'loss_transient';
}

interface CallServiceOptions {
  /** Nombre del canal de voz, para la notificación. */
  channelName: string;
  /** «Colgar» en la notificación. */
  onHangup: () => void;
  /** «Silenciar» / «Activar micro» en la notificación (la web cambia el micro y lo confirma con `setAndroidCallMuted`). */
  onToggleMute?: () => void;
  /** Otra app o una llamada de teléfono se llevó el audio. */
  onFocusLost: () => void;
  /** El audio volvió a la app. */
  onFocusRegained: () => void;
}

/**
 * Mientras el componente está montado (= se está en un canal de voz), mantiene el servicio de llamada del
 * cascarón Android. Se arranca al montar, con la app en primer plano: Android no deja iniciar un servicio de
 * micrófono desde segundo plano, y sin él la página se congela y el micro se corta al apagar la pantalla.
 *
 * Al montar puede que el permiso de micrófono aún no esté concedido (lo pide la WebView al activar el micro): el
 * servicio arranca entonces solo con reproducción. Devuelve `refresh`, que hay que llamar cada vez que el micro
 * se active bien, para que el servicio añada el tipo micrófono. Si el permiso se deniega no pasa nada: la sala
 * sigue en modo escucha.
 */
export function useAndroidCallService({ channelName, onHangup, onToggleMute, onFocusLost, onFocusRegained }: CallServiceOptions): () => void {
  const handlers = useRef({ onHangup, onToggleMute, onFocusLost, onFocusRegained });
  handlers.current = { onHangup, onToggleMute, onFocusLost, onFocusRegained };

  const start = useCallback(() => {
    const call = capacitor()?.Plugins?.Call;
    if (!call) return;
    safeCall(() => call.start({ title: `En la sala · ${channelName}`, text: 'Toca para volver a la llamada' }));
  }, [channelName]);

  useEffect(start, [start]);

  useEffect(() => {
    const call = capacitor()?.Plugins?.Call;
    if (!call) return;
    let disposed = false;
    const handles: PluginListenerHandle[] = [];
    const keep = (h: PluginListenerHandle) => (disposed ? safeCall(() => h.remove()) : handles.push(h));
    listen(
      () =>
        call.addListener('audioFocus', ({ state }) => {
          if (focusLost(state)) handlers.current.onFocusLost();
          else if (state === 'gain') handlers.current.onFocusRegained();
        }),
      keep,
    );
    listen(() => call.addListener('hangup', () => handlers.current.onHangup()), keep);
    listen(() => call.addListener('muteToggle', () => handlers.current.onToggleMute?.()), keep);
    return () => {
      disposed = true;
      handles.forEach((h) => safeCall(() => h.remove()));
      safeCall(() => call.stop());
    };
  }, []);

  return start;
}

/** Refleja el micro en la notificación de llamada (botón «Silenciar» o «Activar micro»). */
export function setAndroidCallMuted(muted: boolean): void {
  const call = capacitor()?.Plugins?.Call;
  if (call?.setMuted) safeCall(() => call.setMuted!({ muted }));
}

const ROUTE_ORDER: AndroidAudioRoute[] = ['speaker', 'earpiece', 'wired', 'bluetooth'];

function normalizeRoutes(info: Partial<AndroidRoutesInfo> | null | undefined): AndroidRoutesInfo {
  const routes = Array.isArray(info?.routes) ? ROUTE_ORDER.filter((r) => info!.routes!.includes(r)) : [];
  const current = info?.current && ROUTE_ORDER.includes(info.current) ? info.current : null;
  const p = info?.bluetoothPermission;
  return { routes, current, bluetoothPermission: p === 'granted' || p === 'denied' ? p : 'prompt' };
}

/**
 * Salida de audio en la app Android mientras `active` (en llamada): las disponibles, la actual y `select`.
 * En cuanto aparece un dispositivo Bluetooth sin el permiso BLUETOOTH_CONNECT se pide una vez: es el momento en
 * que hace falta, y sin él la llamada no pasa a los auriculares BT. Fuera de Android, `routes` está vacío.
 */
export function useAndroidAudioRoutes(active: boolean): AndroidRoutesInfo & { select: (r: AndroidAudioRoute) => void } {
  const [info, setInfo] = useState<AndroidRoutesInfo>({ routes: [], current: null, bluetoothPermission: 'prompt' });
  const askedRef = useRef(false);
  useEffect(() => {
    const call = capacitor()?.Plugins?.Call;
    if (!active || !call?.routes) return;
    let disposed = false;
    const apply = (raw: Partial<AndroidRoutesInfo> | null | undefined) => {
      if (disposed) return;
      const next = normalizeRoutes(raw);
      setInfo(next);
      if (next.routes.includes('bluetooth') && next.bluetoothPermission === 'prompt' && !askedRef.current && call.requestBluetooth) {
        askedRef.current = true;
        void call.requestBluetooth().then(apply, () => undefined);
      }
    };
    void call.routes().then(apply, () => undefined);
    let handle: PluginListenerHandle | null = null;
    listen(() => call.addListener('routes', apply), (h) => (disposed ? safeCall(() => h.remove()) : (handle = h)));
    return () => {
      disposed = true;
      if (handle) safeCall(() => handle!.remove());
    };
  }, [active]);
  const select = useCallback((route: AndroidAudioRoute) => {
    const call = capacitor()?.Plugins?.Call;
    if (!call?.setRoute) return;
    void call.setRoute({ route }).then((raw) => setInfo(normalizeRoutes(raw)), () => undefined);
  }, []);
  return { ...info, select };
}

/** Capas que el botón Atrás cierra antes de salir: diálogos, visor de imágenes, menús y selectores. */
const BACK_CLOSABLE = '[aria-modal="true"], [role="dialog"], [role="menu"]';

/**
 * Qué hace el botón Atrás de Android, en orden: salir de pantalla completa → cerrar la capa abierta más
 * reciente (con Escape, como en el escritorio) → cerrar el cajón de canales → mandar la app al fondo (nunca
 * la cierra: así una llamada sigue en curso).
 */
export function handleAndroidBack(doc: Document = document, minimize: () => void = () => undefined): void {
  if (doc.fullscreenElement) {
    void doc.exitFullscreen?.().catch(() => undefined);
    return;
  }
  if (doc.querySelector(BACK_CLOSABLE)) {
    const target = (doc.activeElement as HTMLElement | null) ?? doc.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    return;
  }
  const backdrop = doc.querySelector<HTMLElement>('.app-shell.nav-open .sidebar-backdrop');
  if (backdrop) {
    backdrop.click();
    return;
  }
  minimize();
}

/** Conecta el botón Atrás del cascarón (una vez, al arrancar la app). Fuera de Android no hace nada. */
export function installAndroidBackButton(): void {
  const cap = capacitor();
  const app = cap?.Plugins?.App;
  if (!app) return;
  const shell = cap?.Plugins?.Shell;
  listen(() => app.addListener('backButton', () => handleAndroidBack(document, () => safeCall(() => shell?.minimize()))));
}

/** Ya se pidió una vez quitar la optimización de batería (no se insiste: es un diálogo del sistema). */
const BATTERY_ASKED_KEY = 'd2.android.batteryAsked';

/**
 * Da de alta este móvil para los avisos (menciones, respuestas, @todos y «llamar a todos») tras entrar con una
 * sesión: el backend devuelve el servidor ntfy y un tópico secreto propio de esta sesión, y el plugin nativo se
 * suscribe. La primera vez pide el permiso de notificaciones y, una sola vez, la excepción de batería.
 * Fuera de Android, sin sesión o con los avisos desactivados en el servidor no hace nada. Nunca lanza.
 */
export async function registerAndroidPush(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const push = capacitor()?.Plugins?.Push;
  if (!push) return false;
  try {
    const res = await fetchImpl('/api/push/devices', { method: 'POST', credentials: 'include' });
    if (!res.ok) return false; // 401 sin sesión, 503 avisos sin configurar en el servidor
    const data = (await res.json()) as { server?: unknown; topic?: unknown };
    if (typeof data.server !== 'string' || typeof data.topic !== 'string') return false;
    await push.configure({ server: data.server, topic: data.topic });
    const status = await push.status().catch(() => ({}) as Awaited<ReturnType<PushPlugin['status']>>);
    if (status.notifications === false) await push.requestPermissions().catch(() => undefined);
    if (status.batteryExempt === false && !localStorage.getItem(BATTERY_ASKED_KEY)) {
      localStorage.setItem(BATTERY_ASKED_KEY, '1');
      await push.requestBatteryExemption().catch(() => undefined);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Antes de cerrar sesión: borra el tópico de este móvil en el backend (la sesión se lo llevaría igual, pero así no
 * depende de ello). No lanza.
 */
export async function unregisterAndroidPush(fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!capacitor()?.Plugins?.Push) return;
  try {
    await fetchImpl('/api/push/devices/current', { method: 'DELETE', credentials: 'include' });
  } catch {
    // sin red: la sesión, al cerrarse, borra el tópico igualmente
  }
}

/** Al cerrar sesión: el tópico deja de servir, así que se deja de escuchar. */
export function clearAndroidPush(): void {
  const push = capacitor()?.Plugins?.Push;
  if (push) safeCall(() => push.clear());
}

/**
 * Una vez al arrancar: registra los avisos si ya hay sesión (si no, lo hace `api.login`). Al volver al frente se
 * registra otra vez: renueva el tópico si la sesión cambió y reabre el servicio si murió. Si la app está delante o
 * no (y por tanto si hacen falta avisos) lo dice la web al servidor por el WebSocket, como el navegador y el
 * escritorio (`client:visibility` en useRoomStore).
 */
export function installAndroidPush(doc: Document = document): void {
  if (!capacitor()?.Plugins?.Push) return;
  void registerAndroidPush();
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'visible') void registerAndroidPush();
  });
}

/** Aviso tocado en Android: abrir ese canal (y con `join`, entrar en la sala de voz: «Unirme»). */
export interface AndroidNoticeOpen {
  channelId: number;
  join: boolean;
}

/**
 * Lleva a la web los avisos tocados y borra los del canal que se está leyendo (cascarón 2.12+; si no, no-op).
 *  - `open(target)` se llama con el canal del aviso; devuelve false si aún no se puede (los canales no han cargado,
 *    p. ej. en un arranque en frío), y entonces se reintenta cada vez que cambia `retryKey`.
 *  - `viewingTextChannelId`: el canal de texto a la vista; con la app delante, sus avisos se borran (ya está leído).
 */
export function useAndroidNotices({
  open,
  retryKey,
  viewingTextChannelId,
}: {
  open: (target: AndroidNoticeOpen) => boolean;
  retryKey: unknown;
  viewingTextChannelId: number | null;
}): void {
  const openRef = useRef(open);
  openRef.current = open;
  const [pending, setPending] = useState<AndroidNoticeOpen | null>(null);

  useEffect(() => {
    const push = capacitor()?.Plugins?.Push;
    if (!push?.addListener) return;
    let disposed = false;
    let handle: PluginListenerHandle | null = null;
    listen(
      () =>
        push.addListener!('open', (e) => {
          const channelId = Number(e?.channelId);
          if (!Number.isInteger(channelId) || channelId <= 0) return;
          const target = { channelId, join: e?.join === true };
          if (!openRef.current(target)) setPending(target);
        }),
      (h) => (disposed ? safeCall(() => h.remove()) : (handle = h)),
    );
    return () => {
      disposed = true;
      if (handle) safeCall(() => handle!.remove());
    };
  }, []);

  useEffect(() => {
    if (pending && openRef.current(pending)) setPending(null);
  }, [pending, retryKey]);

  useEffect(() => {
    const push = capacitor()?.Plugins?.Push;
    if (!push?.clearChannel || viewingTextChannelId === null) return;
    const clear = () => {
      if (document.visibilityState === 'visible') safeCall(() => push.clearChannel!({ channelId: viewingTextChannelId }));
    };
    clear();
    document.addEventListener('visibilitychange', clear);
    return () => document.removeEventListener('visibilitychange', clear);
  }, [viewingTextChannelId]);
}
