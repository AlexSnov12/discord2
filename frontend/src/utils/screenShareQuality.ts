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
  /** Fotogramas descartados en el intervalo. */
  framesDropped?: number;
  /** Fotogramas descartados acumulados en la sesión. */
  totalFramesDropped?: number;
  /** Congelones ocurridos en el intervalo. */
  freezeCount?: number;
  /** Congelones acumulados en la sesión. */
  totalFreezes?: number;
  /** Duración de congelones en el intervalo (ms). */
  freezeMs?: number;
  /** Duración acumulada de congelones (ms). */
  totalFreezeMs?: number;
  /** Paquetes perdidos en el intervalo. */
  packetsLost?: number;
  /** NACK enviados en el intervalo. */
  nackCount?: number;
  /** PLI enviados en el intervalo. */
  pliCount?: number;
  /** Retardo medio del búfer de jitter en el intervalo (ms). */
  jitterBufferMs?: number;
  /** Códec negociado (p. ej. `H264`, `VP8`). */
  codec?: string;
  /** Implementación del decodificador (`VaapiVideoDecoder`, `FFmpeg`, `D3D11VideoDecoder`, ...). */
  decoderImplementation?: string;
  /** `true` si el navegador declara decodificación eficiente (hardware). */
  powerEfficientDecoder?: boolean;
}

export interface ReceivedStatsSample {
  timestamp: number;
  framesDecoded: number;
  bytesReceived: number;
  frameWidth?: number;
  frameHeight?: number;
  framesDropped?: number;
  freezeCount?: number;
  totalFreezesDuration?: number;
  packetsLost?: number;
  nackCount?: number;
  pliCount?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  decoderImplementation?: string;
  powerEfficientDecoder?: boolean;
  mimeType?: string;
}

interface RawRtcStat {
  id?: string;
  type?: string;
  timestamp?: number;
  kind?: string;
  mediaType?: string;
  frameWidth?: number;
  frameHeight?: number;
  framesDecoded?: number;
  bytesReceived?: number;
  framesDropped?: number;
  freezeCount?: number;
  totalFreezesDuration?: number;
  packetsLost?: number;
  nackCount?: number;
  pliCount?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  decoderImplementation?: string;
  powerEfficientDecoder?: boolean;
  codecId?: string;
  mimeType?: string;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Normaliza un MIME de códec (`video/H264` → `H264`). */
export function normalizeCodecName(mimeType?: string): string | undefined {
  const clean = nonEmptyString(mimeType);
  if (!clean) return undefined;
  const slash = clean.indexOf('/');
  const name = slash >= 0 ? clean.slice(slash + 1).trim() : clean;
  return name ? name.toUpperCase() : undefined;
}

/**
 * Extrae una muestra de vídeo entrante (`inbound-rtp` + `codec`) a partir de
 * `track.getRTCStatsReport()`. Devuelve `null` si el informe no tiene estadísticas de vídeo.
 */
export function extractInboundVideoSample(report: RTCStatsReport): ReceivedStatsSample | null {
  let bestInbound: RawRtcStat | null = null;
  const codecs = new Map<string, string>();

  report.forEach((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const stat = raw as RawRtcStat;
    if (stat.type === 'codec') {
      const id = nonEmptyString(stat.id);
      const mime = nonEmptyString(stat.mimeType);
      if (id && mime) codecs.set(id, mime);
      return;
    }
    if (stat.type !== 'inbound-rtp') return;
    const kind = stat.kind ?? stat.mediaType;
    if (kind !== 'video') return;
    if (
      !bestInbound ||
      (finiteNumber(stat.bytesReceived) ?? 0) > (finiteNumber(bestInbound.bytesReceived) ?? 0) ||
      (finiteNumber(stat.framesDecoded) ?? 0) > (finiteNumber(bestInbound.framesDecoded) ?? 0)
    ) {
      bestInbound = stat;
    }
  });

  if (!bestInbound) return null;
  const inbound = bestInbound as RawRtcStat;
  const timestamp = finiteNumber(inbound.timestamp);
  if (timestamp === undefined) return null;

  const sample: ReceivedStatsSample = {
    timestamp,
    framesDecoded: finiteNumber(inbound.framesDecoded) ?? 0,
    bytesReceived: finiteNumber(inbound.bytesReceived) ?? 0,
  };
  const frameWidth = finiteNumber(inbound.frameWidth);
  const frameHeight = finiteNumber(inbound.frameHeight);
  const framesDropped = finiteNumber(inbound.framesDropped);
  const freezeCount = finiteNumber(inbound.freezeCount);
  const totalFreezesDuration = finiteNumber(inbound.totalFreezesDuration);
  const packetsLost = finiteNumber(inbound.packetsLost);
  const nackCount = finiteNumber(inbound.nackCount);
  const pliCount = finiteNumber(inbound.pliCount);
  const jitterBufferDelay = finiteNumber(inbound.jitterBufferDelay);
  const jitterBufferEmittedCount = finiteNumber(inbound.jitterBufferEmittedCount);
  const decoderImplementation = nonEmptyString(inbound.decoderImplementation);
  const mimeType = nonEmptyString(inbound.codecId)
    ? codecs.get(inbound.codecId!.trim())
    : undefined;

  if (frameWidth !== undefined) sample.frameWidth = frameWidth;
  if (frameHeight !== undefined) sample.frameHeight = frameHeight;
  if (framesDropped !== undefined) sample.framesDropped = framesDropped;
  if (freezeCount !== undefined) sample.freezeCount = freezeCount;
  if (totalFreezesDuration !== undefined) sample.totalFreezesDuration = totalFreezesDuration;
  if (packetsLost !== undefined) sample.packetsLost = packetsLost;
  if (nackCount !== undefined) sample.nackCount = nackCount;
  if (pliCount !== undefined) sample.pliCount = pliCount;
  if (jitterBufferDelay !== undefined) sample.jitterBufferDelay = jitterBufferDelay;
  if (jitterBufferEmittedCount !== undefined) {
    sample.jitterBufferEmittedCount = jitterBufferEmittedCount;
  }
  if (decoderImplementation !== undefined) sample.decoderImplementation = decoderImplementation;
  if (typeof inbound.powerEfficientDecoder === 'boolean') {
    sample.powerEfficientDecoder = inbound.powerEfficientDecoder;
  }
  if (mimeType !== undefined) sample.mimeType = mimeType;

  return sample;
}

/**
 * Convierte dos muestras de recepción (`getRTCStatsReport()` o `getReceiverStats()`) en tasas
 * y métricas de diagnóstico sobre el intervalo. Devuelve `null` si no hay muestra anterior
 * utilizable.
 */
export function deriveReceivedStats(
  prev: ReceivedStatsSample | null,
  next: ReceivedStatsSample,
): ReceivedVideoStats | null {
  if (!prev) return null;
  const dtMs = next.timestamp - prev.timestamp;
  if (!(dtMs > 0)) return null;
  const frames = Math.max(0, next.framesDecoded - prev.framesDecoded);
  const bytes = Math.max(0, next.bytesReceived - prev.bytesReceived);
  const out: ReceivedVideoStats = {
    width: next.frameWidth ?? 0,
    height: next.frameHeight ?? 0,
    fps: Math.round((frames * 1000) / dtMs),
    kbps: Math.round((bytes * 8) / dtMs),
  };

  if (next.framesDropped !== undefined) {
    out.framesDropped = Math.max(0, next.framesDropped - (prev.framesDropped ?? next.framesDropped));
    out.totalFramesDropped = Math.max(0, next.framesDropped);
  }
  if (next.freezeCount !== undefined) {
    out.freezeCount = Math.max(0, next.freezeCount - (prev.freezeCount ?? next.freezeCount));
    out.totalFreezes = Math.max(0, next.freezeCount);
  }
  if (next.totalFreezesDuration !== undefined) {
    const prevDur = prev.totalFreezesDuration ?? next.totalFreezesDuration;
    out.freezeMs = Math.round(Math.max(0, next.totalFreezesDuration - prevDur) * 1000);
    out.totalFreezeMs = Math.round(Math.max(0, next.totalFreezesDuration) * 1000);
  }
  if (next.packetsLost !== undefined) {
    out.packetsLost = Math.max(0, next.packetsLost - (prev.packetsLost ?? next.packetsLost));
  }
  if (next.nackCount !== undefined) {
    out.nackCount = Math.max(0, next.nackCount - (prev.nackCount ?? next.nackCount));
  }
  if (next.pliCount !== undefined) {
    out.pliCount = Math.max(0, next.pliCount - (prev.pliCount ?? next.pliCount));
  }
  if (next.jitterBufferDelay !== undefined && next.jitterBufferEmittedCount !== undefined) {
    const dDelay = next.jitterBufferDelay - (prev.jitterBufferDelay ?? next.jitterBufferDelay);
    const dEmitted =
      next.jitterBufferEmittedCount -
      (prev.jitterBufferEmittedCount ?? next.jitterBufferEmittedCount);
    if (dEmitted > 0 && dDelay >= 0) {
      out.jitterBufferMs = Math.round((dDelay / dEmitted) * 1000);
    } else if (next.jitterBufferEmittedCount > 0 && next.jitterBufferDelay >= 0) {
      out.jitterBufferMs = Math.round(
        (next.jitterBufferDelay / next.jitterBufferEmittedCount) * 1000,
      );
    }
  }
  const codec = normalizeCodecName(next.mimeType);
  if (codec !== undefined) out.codec = codec;
  const decoder = nonEmptyString(next.decoderImplementation);
  if (decoder !== undefined) out.decoderImplementation = decoder;
  if (typeof next.powerEfficientDecoder === 'boolean') {
    out.powerEfficientDecoder = next.powerEfficientDecoder;
  }

  return out;
}

function shortDecoderName(impl: string): string {
  const trimmed = impl.trim();
  if (!trimmed) return '';
  if (/^vaapi/i.test(trimmed)) return 'VAAPI';
  if (/^d3d11/i.test(trimmed)) return 'D3D11';
  if (/^nvdec/i.test(trimmed)) return 'NVDEC';
  if (/^external/i.test(trimmed)) return 'External';
  const stripped = trimmed.replace(/VideoDecoder$/i, '');
  return stripped || trimmed;
}

function formatDecoderBadge(s: ReceivedVideoStats): string {
  const dec = s.decoderImplementation ? shortDecoderName(s.decoderImplementation) : '';
  const hw =
    s.powerEfficientDecoder === true
      ? 'HW'
      : s.powerEfficientDecoder === false
        ? 'SW'
        : '';
  const main = s.codec && dec ? `${s.codec}/${dec}` : s.codec || dec;
  if (main && hw) return `${main} (${hw})`;
  return main || hw;
}

function formatBitrate(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1).replace('.', ',')} Mbps` : `${kbps} kbps`;
}

/**
 * Texto compacto para la pastilla de diagnóstico:
 * «1920×1080 · 60 fps · 7,8 Mbps» (y, si se conocen, decodificador y congelones).
 */
export function formatReceivedStats(s: ReceivedVideoStats): string {
  const res = s.width > 0 && s.height > 0 ? `${s.width}×${s.height}` : '—';
  const parts = [`${res} · ${s.fps} fps · ${formatBitrate(s.kbps)}`];
  const decoder = formatDecoderBadge(s);
  if (decoder) parts.push(decoder);
  const freezes = s.totalFreezes ?? s.freezeCount ?? 0;
  if (freezes > 0) parts.push(`${freezes} cong.`);
  return parts.join(' · ');
}

/** Texto detallado para el tooltip (`title`) de la pastilla de diagnóstico del receptor. */
export function formatReceivedStatsTooltip(s: ReceivedVideoStats): string {
  const res = s.width > 0 && s.height > 0 ? `${s.width}×${s.height}` : '—';
  const lines = [`Recibido: ${res} · ${s.fps} fps · ${formatBitrate(s.kbps)}`];
  if (s.codec || s.decoderImplementation || s.powerEfficientDecoder !== undefined) {
    const hw =
      s.powerEfficientDecoder === true
        ? ' (hardware)'
        : s.powerEfficientDecoder === false
          ? ' (software)'
          : '';
    const decParts = [s.codec, s.decoderImplementation].filter(Boolean).join(' · ') || '—';
    lines.push(`Decodificador: ${decParts}${hw}`);
  }
  if (s.jitterBufferMs !== undefined) {
    lines.push(`Búfer de jitter: ${s.jitterBufferMs} ms`);
  }
  if (s.framesDropped !== undefined || s.totalFramesDropped !== undefined) {
    const interval = s.framesDropped ?? 0;
    const total = s.totalFramesDropped ?? interval;
    lines.push(`Fotogramas descartados: ${interval} (${total} total)`);
  }
  if (s.totalFreezes !== undefined || s.freezeCount !== undefined) {
    const count = s.totalFreezes ?? s.freezeCount ?? 0;
    const durMs = s.totalFreezeMs ?? s.freezeMs ?? 0;
    const durText =
      durMs > 0 ? ` (${(durMs / 1000).toFixed(1).replace('.', ',')} s)` : '';
    lines.push(`Congelones: ${count}${durText}`);
  }
  if (s.packetsLost !== undefined || s.nackCount !== undefined || s.pliCount !== undefined) {
    lines.push(
      `Red: ${s.packetsLost ?? 0} perdidos · NACK ${s.nackCount ?? 0} · PLI ${s.pliCount ?? 0}`,
    );
  }
  return lines.join('\n');
}

/** Línea estructurada para `console.info` periódico (cada 10 s) en el receptor web. */
export function formatReceivedStatsLog(
  label: string,
  s: ReceivedVideoStats,
  req: Dimensions,
  tile: Dimensions,
): string {
  const res = s.width > 0 && s.height > 0 ? `${s.width}x${s.height}` : '-';
  const hw = s.powerEfficientDecoder === undefined ? '-' : String(s.powerEfficientDecoder);
  return (
    `[pantalla-stats] ${label}: ${res} ${s.fps}fps ${s.kbps}kbps` +
    ` | drop=${s.framesDropped ?? '-'}(${s.totalFramesDropped ?? '-'})` +
    ` freeze=${s.freezeCount ?? '-'}(${s.freezeMs ?? '-'}ms)` +
    ` total_freeze=${s.totalFreezes ?? '-'}(${s.totalFreezeMs ?? '-'}ms)` +
    ` jb=${s.jitterBufferMs !== undefined ? `${s.jitterBufferMs}ms` : '-'}` +
    ` lost=${s.packetsLost ?? '-'} nack=${s.nackCount ?? '-'} pli=${s.pliCount ?? '-'}` +
    ` | codec=${s.codec ?? '-'} dec=${s.decoderImplementation ?? '-'} hw=${hw}` +
    ` | tile=${tile.width}x${tile.height} req=${req.width}x${req.height}`
  );
}
