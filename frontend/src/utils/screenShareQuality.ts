import type { RemoteVideoTrack } from 'livekit-client';

/**
 * Calidad de recepción de pantallas compartidas remotas.
 *
 * Con `adaptiveStream`, livekit-client pide al SFU las dimensiones del elemento `<video>` en
 * píxeles CSS (densidad 1 salvo que `devicePixelRatio` > 2). El SFU elige la capa con la altura
 * de la lista de capas publicadas: con las dos capas del motor nativo ([q 360, h 1080] y una
 * tolerancia de 0,9) cualquier mosaico de menos de ~400 px CSS de alto recibe la capa q. En
 * la ventana de escritorio (1280×800 por defecto, o escalado fraccional) el mosaico de la
 * pantalla suele quedarse por debajo: el visor ve la capa de 360p aunque la tenga «grande».
 *
 * Una pantalla compartida es texto: en cuanto se ve a un tamaño útil se pide la resolución
 * completa; solo las miniaturas (tira de participantes, mosaicos diminutos) siguen adaptándose.
 */

/** Altura CSS mínima del mosaico a partir de la cual se pide la capa completa. */
export const SCREEN_SHARE_FULL_RES_MIN_CSS_HEIGHT = 200;

/** Dimensiones que garantizan la capa más alta publicada (hasta 4K). */
export const SCREEN_SHARE_FULL_RES_REQUEST = { width: 3840, height: 2160 } as const;

export interface Dimensions {
  width: number;
  height: number;
}

/**
 * Dimensiones que se piden al SFU para un mosaico de pantalla remota de `cssWidth`×`cssHeight`
 * píxeles CSS. Un elemento oculto (0×0) no pide nada.
 */
export function screenShareRequestDimensions(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio = 1,
): Dimensions {
  if (!(cssWidth > 0) || !(cssHeight > 0)) return { width: 0, height: 0 };
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 1 ? devicePixelRatio : 1;
  const physical = { width: Math.round(cssWidth * dpr), height: Math.round(cssHeight * dpr) };
  if (cssHeight < SCREEN_SHARE_FULL_RES_MIN_CSS_HEIGHT) return physical;
  return {
    width: Math.max(physical.width, SCREEN_SHARE_FULL_RES_REQUEST.width),
    height: Math.max(physical.height, SCREEN_SHARE_FULL_RES_REQUEST.height),
  };
}

/** Subconjunto de `ElementInfo` de livekit-client (API pública `observeElementInfo`). */
interface BoostElementInfo {
  element: object;
  width(): number;
  height(): number;
  visible: boolean;
  pictureInPicture: boolean;
  visibilityChangedAt: number | undefined;
  handleResize?: () => void;
  handleVisibilityChanged?: () => void;
  observe(): void;
  stopObserving(): void;
}

type ObservableTrack = Pick<RemoteVideoTrack, 'observeElementInfo' | 'stopObservingElementInfo'> & {
  isAdaptiveStream?: boolean;
};

/**
 * Añade al seguimiento de `adaptiveStream` de `track` un segundo observador del mismo `<video>`
 * que informa de las dimensiones de `screenShareRequestDimensions`. livekit-client pide el
 * máximo de todos sus observadores, así que el tamaño real sigue mandando en miniaturas y
 * el elemento propio de `attach()` sigue decidiendo la visibilidad (este nunca se declara
 * visible: no impide pausar la pista oculta). Devuelve la función que lo retira.
 */
export function boostScreenShareRequest(
  track: ObservableTrack,
  element: HTMLElement,
  getDevicePixelRatio: () => number = () =>
    typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
): () => void {
  if (!track.isAdaptiveStream || typeof track.observeElementInfo !== 'function') {
    return () => undefined;
  }
  let resizeObserver: ResizeObserver | null = null;
  const size = () =>
    screenShareRequestDimensions(element.clientWidth, element.clientHeight, getDevicePixelRatio());
  const info: BoostElementInfo = {
    // Objeto propio, no el `<video>`: `attach()` no añade su observador si ya hay uno con el
    // mismo elemento y `detach()` retira todos los del elemento. Así ambos siguen intactos.
    element: { boostFor: element },
    width: () => size().width,
    height: () => size().height,
    visible: false,
    pictureInPicture: false,
    visibilityChangedAt: 0,
    observe() {
      if (typeof ResizeObserver === 'undefined') return;
      resizeObserver = new ResizeObserver(() => info.handleResize?.());
      resizeObserver.observe(element);
    },
    stopObserving() {
      resizeObserver?.disconnect();
      resizeObserver = null;
    },
  };
  track.observeElementInfo(info);
  return () => track.stopObservingElementInfo(info);
}

export interface ReceivedVideoStats {
  width: number;
  height: number;
  fps: number;
  kbps: number;
}

interface StatsSample {
  timestamp: number;
  framesDecoded: number;
  bytesReceived: number;
}

/**
 * Convierte dos muestras de `getReceiverStats()` en fps y kbps recibidos. Devuelve null si no
 * hay muestra anterior utilizable.
 */
export function deriveReceivedStats(
  prev: StatsSample | null,
  next: StatsSample & { frameWidth?: number; frameHeight?: number },
): ReceivedVideoStats | null {
  if (!prev) return null;
  const dtMs = next.timestamp - prev.timestamp;
  if (!(dtMs > 0)) return null;
  const frames = Math.max(0, next.framesDecoded - prev.framesDecoded);
  const bytes = Math.max(0, next.bytesReceived - prev.bytesReceived);
  return {
    width: next.frameWidth ?? 0,
    height: next.frameHeight ?? 0,
    fps: Math.round((frames * 1000) / dtMs),
    kbps: Math.round((bytes * 8) / dtMs),
  };
}

/** Texto compacto para la pastilla de diagnóstico: «1920×1080 · 60 fps · 7,8 Mbps». */
export function formatReceivedStats(s: ReceivedVideoStats): string {
  const rate =
    s.kbps >= 1000
      ? `${(s.kbps / 1000).toFixed(1).replace('.', ',')} Mbps`
      : `${s.kbps} kbps`;
  const res = s.width > 0 && s.height > 0 ? `${s.width}×${s.height}` : '—';
  return `${res} · ${s.fps} fps · ${rate}`;
}
