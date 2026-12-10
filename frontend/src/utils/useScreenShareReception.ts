import { useEffect, useState, type RefObject } from 'react';
import type { RemoteVideoTrack, Track } from 'livekit-client';
import {
  boostScreenShareRequest,
  deriveReceivedStats,
  formatReceivedStats,
  screenShareRequestDimensions,
  type ReceivedVideoStats,
} from './screenShareQuality.js';

const STATS_INTERVAL_MS = 2000;

function isRemoteVideo(track: Track): track is RemoteVideoTrack {
  const t = track as unknown as Partial<RemoteVideoTrack>;
  return typeof t.getReceiverStats === 'function' && typeof t.observeElementInfo === 'function';
}

/**
 * Para una pantalla compartida remota: pide la capa completa cuando el mosaico es útil (ver
 * `screenShareQuality.ts`) y mide lo que llega de verdad (resolución, fps y bitrate) para la
 * pastilla de diagnóstico. Escribe en consola cada cambio de lo pedido o de la resolución
 * recibida, para confirmar en pruebas qué capa sirve el SFU.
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
    let prev: { timestamp: number; framesDecoded: number; bytesReceived: number } | null = null;
    let lastLog = '';
    let cancelled = false;

    const sample = async () => {
      const raw = await track.getReceiverStats().catch(() => undefined);
      if (cancelled || !raw) return;
      const next = {
        timestamp: raw.timestamp,
        framesDecoded: raw.framesDecoded ?? 0,
        bytesReceived: raw.bytesReceived ?? 0,
        frameWidth: raw.frameWidth,
        frameHeight: raw.frameHeight,
      };
      const derived = deriveReceivedStats(prev, next);
      prev = next;
      if (!derived) return;
      setStats(derived);
      const req = screenShareRequestDimensions(
        el.clientWidth,
        el.clientHeight,
        window.devicePixelRatio || 1,
      );
      const key = `${req.width}x${req.height}|${derived.width}x${derived.height}`;
      if (key !== lastLog) {
        lastLog = key;
        console.info(
          `[pantalla] ${label}: mosaico ${el.clientWidth}×${el.clientHeight} CSS, ` +
            `pedido ${req.width}×${req.height}, recibido ${formatReceivedStats(derived)}` +
            (derived.height > 0 && derived.height <= 400 ? ' (capa baja)' : ''),
        );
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
