import { useEffect, useRef, useState } from 'react';
import { PhoneCall, PhoneOff, Volume2 } from 'lucide-react';
import type { IncomingRing } from '../state/useRoomStore.js';
import { feedback } from '../utils/feedback.js';

/**
 * How long a «Llamar a todos» rings (same as the Android notification, PushNotifications.RING_TIMEOUT_MS, and the
 * backend's RING_CALL_SEC). A short sound loops until then; a longer one is cut there. The banner stays.
 */
export const RING_CALL_MS = 45_000;

interface IncomingCallBannerProps {
  ring: IncomingRing;
  onAccept: () => void;
  onDismiss: () => void;
}

export function IncomingCallBanner({ ring, onAccept, onDismiss }: IncomingCallBannerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  useEffect(() => {
    setAutoplayBlocked(false);
    const el = audioRef.current;
    // Without a custom ring sound the deck's own bell (B4) plays once; the banner stays visible.
    if (!ring.audioUrl) {
      feedback('ring');
      return;
    }
    if (!el) return;
    el.volume = 0.85;
    el.currentTime = 0;
    void el.play().catch(() => {
      setAutoplayBlocked(true);
    });
    // The call is over: silence, but the banner stays so it can still be accepted.
    const stop = window.setTimeout(() => {
      el.pause();
      setAutoplayBlocked(false);
    }, RING_CALL_MS);
    return () => {
      window.clearTimeout(stop);
      el.pause();
      el.currentTime = 0;
    };
  }, [ring.ringId, ring.audioUrl]);

  return (
    <div className="incoming-call-banner" role="alertdialog" aria-label="Llamada entrante">
      <audio ref={audioRef} src={ring.audioUrl} loop playsInline />
      <div className="incoming-call-info">
        <div className="incoming-call-pulse">
          <PhoneCall size={20} />
        </div>
        <div>
          <strong>{ring.fromUsername} está llamando a todos</strong>
          <small>Sala de voz: {ring.channelName}</small>
        </div>
      </div>

      <div className="incoming-call-actions">
        {autoplayBlocked && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => {
              setAutoplayBlocked(false);
              void audioRef.current?.play().catch(() => undefined);
            }}
          >
            <Volume2 size={14} />
            Activar sonido
          </button>
        )}
        <button type="button" className="btn-primary btn-sm" onClick={onAccept}>
          <PhoneCall size={14} />
          Aceptar y unirse
        </button>
        <button type="button" className="btn-danger btn-sm" onClick={onDismiss}>
          <PhoneOff size={14} />
          Mutear / Ignorar
        </button>
      </div>
    </div>
  );
}
