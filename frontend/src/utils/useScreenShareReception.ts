import { useEffect, useState, type RefObject } from 'react';
import type { RemoteVideoTrack, Track } from 'livekit-client';
import {
  boostScreenShareRequest,
  deriveReceivedStats,
  extractInboundVideoSample,
  formatReceivedStats,
  formatReceivedStatsLog,
  screenShareRequestDimensions,
  type ReceivedStatsSample,
  type ReceivedVideoStats,
} from './screenShareQuality.js';

const STATS_INTERVAL_MS = 2000;
const PERIODIC_LOG_INTERVAL_MS = 10_000;

function isRemoteVideo(track: Track): track is RemoteVideoTrack {
  const t = track as unknown as Partial<RemoteVideoTrack>;
  return (
    (typeof t.getRTCStatsReport === 'function' || typeof t.getReceiverStats === 'function') &&
    typeof t.observeElementInfo === 'function'
  );
}

async function readInboundSample(track: RemoteVideoTrack): Promise<ReceivedStatsSample | null> {
  if (typeof track.getRTCStatsReport === 'function') {
    const report = await track.getRTCStatsReport().catch(() => undefined);
    if (report) {
      const sample = extractInboundVideoSample(report);
      if (sample) return sample;
    }
  }
  if (typeof track.getReceiverStats !== 'function') return null;
  const raw = await track.getReceiverStats().catch(() => undefined);
  if (!raw) return null;
  return {
    timestamp: raw.timestamp,
    framesDecoded: raw.framesDecoded ?? 0,
    bytesReceived: raw.bytesReceived ?? 0,
    frameWidth: raw.frameWidth,
    frameHeight: raw.frameHeight,
    framesDropped: raw.framesDropped,
    packetsLost: raw.packetsLost,
    nackCount: raw.nackCount,
    pliCount: raw.pliCount,
    decoderImplementation: raw.decoderImplementation,
    mimeType: raw.mimeType,
  };
}

/**
 * Para una pantalla compartida remota: pide la capa completa cuando el mosaico es útil (ver
 * `screenShareQuality.ts`) y mide lo que llega de verdad (resolución, fps, bitrate, decodificador,
 * descartes, congelones y búfer de jitter) para la pastilla de diagnóstico. Escribe en consola
 * cada cambio de lo pedido o de la resolución recibida, y un resumen completo cada 10 s.
 */
export function useScreenShareReception(
  track: Track,
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  label: string,
): ReceivedVideoStats | null {
  const [stats, setStats] = useState<ReceivedVideoStats | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!enabled || !el || !isRemoteVideo(track)) {
      setStats(null);
      return;
    }
    // El elemento ya está enlazado con `attach()` (efecto anterior del mosaico).
    const stopBoost = boostScreenShareRequest(track, el);
    let prev: ReceivedStatsSample | null = null;
    let periodicBaseline: ReceivedStatsSample | null = null;
    let lastLog = '';
    let cancelled = false;

    const sample = async () => {
      const next = await readInboundSample(track);
      if (cancelled || !next) return;
      if (!periodicBaseline || next.timestamp < periodicBaseline.timestamp) {
        periodicBaseline = next;
      }
      const derived = deriveReceivedStats(prev, next);
      prev = next;
      if (!derived) return;
      setStats(derived);
      const tile = { width: el.clientWidth, height: el.clientHeight };
      const req = screenShareRequestDimensions(
        tile.width,
        tile.height,
        window.devicePixelRatio || 1,
      );
      const key = `${req.width}x${req.height}|${derived.width}x${derived.height}`;
      if (key !== lastLog) {
        lastLog = key;
        console.info(
          `[pantalla] ${label}: mosaico ${tile.width}×${tile.height} CSS, ` +
            `pedido ${req.width}×${req.height}, recibido ${formatReceivedStats(derived)}` +
            (derived.height > 0 && derived.height <= 400 ? ' (capa baja)' : ''),
        );
      }
      if (next.timestamp - periodicBaseline.timestamp >= PERIODIC_LOG_INTERVAL_MS) {
        const windowStats = deriveReceivedStats(periodicBaseline, next);
        periodicBaseline = next;
        if (windowStats) {
          console.info(formatReceivedStatsLog(label, windowStats, req, tile));
        }
      }
    };

    void sample();
    const id = window.setInterval(() => void sample(), STATS_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      stopBoost();
    };
  }, [track, videoRef, enabled, label]);

  return stats;
}
