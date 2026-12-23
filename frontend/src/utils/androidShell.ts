import { useCallback, useEffect, useRef } from 'react';

/**
 * Puente con el cascarón Android (Capacitor, `mobile/`). La web se carga desde el servidor y Capacitor le
 * inyecta `window.Capacitor`; los plugins nativos se usan por `Capacitor.Plugins.<Nombre>` (no se empaqueta
 * `@capacitor/core`). En el navegador y en el escritorio nada de esto existe y todo es un no-op.
 *
 * Plugins (Java, `mobile/android/app/src/main/java/...`):
 *  - `Call`: servicio en primer plano mientras hay voz (micro y audio con la pantalla apagada) y eventos
 *    `audioFocus` ({state}) y `hangup` (botón «Colgar» de la notificación).
 *  - `Shell`: `minimize()`, `getServer()`, `resetServer()`.
 *  - `App` (@capacitor/app): evento `backButton`.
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

interface CallPlugin {
  start(options: { title: string; text: string }): Promise<void>;
  stop(): Promise<void>;
  addListener(event: 'audioFocus', cb: (e: { state: string }) => void): ListenerResult;
  addListener(event: 'hangup', cb: () => void): ListenerResult;
}

interface ShellPlugin {
  minimize(): Promise<void>;
}

interface AppPlugin {
  addListener(event: 'backButton', cb: (e: { canGoBack: boolean }) => void): ListenerResult;
}

interface CapacitorGlobal {
  getPlatform?: () => string;
  Plugins?: { Call?: CallPlugin; Shell?: ShellPlugin; App?: AppPlugin };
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
export function useAndroidCallService({ channelName, onHangup, onFocusLost, onFocusRegained }: CallServiceOptions): () => void {
  const handlers = useRef({ onHangup, onFocusLost, onFocusRegained });
  handlers.current = { onHangup, onFocusLost, onFocusRegained };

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
    return () => {
      disposed = true;
      handles.forEach((h) => safeCall(() => h.remove()));
      safeCall(() => call.stop());
    };
  }, []);

  return start;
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
