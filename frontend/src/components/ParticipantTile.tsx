import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { isBoosted, sliderPercent, VOICE_SLIDER_MAX } from '../utils/volumeCurve.js';
import { HeadphoneOff, MicOff, MoreHorizontal, Radio, SignalLow, Volume2, VolumeX, WifiOff } from 'lucide-react';
import { Avatar } from './Avatar.js';

/** Modelo de tarjeta de participante (WebRTC o lista del motor nativo). */
export interface ParticipantCardModel {
  identity: string;
  name: string;
  isLocal: boolean;
  micEnabled: boolean;
  screenSharing: boolean;
  deafened?: boolean;
  mutedByMe?: boolean;
  /** Only when it is bad (LiveKit's connection quality): good connections show nothing. */
  connection?: 'poor' | 'lost';
}

export type ParticipantStatusIconKey = 'mic-off' | 'deafened' | 'live' | 'muted-by-me' | 'poor' | 'lost';

export interface ParticipantStatusIcon {
  key: ParticipantStatusIconKey;
  label: string;
}

/**
 * Devuelve la lista ordenada de iconos de estado visibles para un participante.
 * Pura para facilitar su verificación con tests unitarios.
 */
export function participantStatusIcons(
  model: Pick<ParticipantCardModel, 'micEnabled' | 'screenSharing' | 'deafened' | 'isLocal' | 'mutedByMe' | 'connection'>,
  mutedByMeOverride?: boolean,
): ParticipantStatusIcon[] {
  const icons: ParticipantStatusIcon[] = [];
  if (!model.micEnabled) {
    icons.push({ key: 'mic-off', label: 'Micrófono silenciado' });
  }
  if (model.deafened) {
    icons.push({ key: 'deafened', label: 'Ensordecido' });
  }
  if (model.screenSharing) {
    icons.push({ key: 'live', label: 'Transmitiendo' });
  }
  const locallyMuted = mutedByMeOverride ?? Boolean(model.mutedByMe);
  if (locallyMuted && !model.isLocal) {
    icons.push({ key: 'muted-by-me', label: 'Silenciado por ti' });
  }
  if (model.connection === 'poor') {
    icons.push({ key: 'poor', label: model.isLocal ? 'Tu conexión va mal: pueden oírte entrecortado' : 'Conexión inestable: puede oírse entrecortado' });
  } else if (model.connection === 'lost') {
    icons.push({ key: 'lost', label: model.isLocal ? 'Tu conexión se está cortando' : 'Conexión perdida: reconectando' });
  }
  return icons;
}

function renderStatusGlyph(key: ParticipantStatusIconKey) {
  switch (key) {
    case 'mic-off':
      return <MicOff size={13} aria-hidden="true" />;
    case 'deafened':
      return <HeadphoneOff size={13} aria-hidden="true" />;
    case 'live':
      return <Radio size={13} aria-hidden="true" />;
    case 'muted-by-me':
      return <VolumeX size={13} aria-hidden="true" />;
    case 'poor':
      return <SignalLow size={13} aria-hidden="true" />;
    case 'lost':
      return <WifiOff size={13} aria-hidden="true" />;
  }
}

export interface ParticipantTileProps {
  participant: ParticipantCardModel;
  avatarSrc?: string | null;
  isSpeaking?: boolean;
  isMuted?: boolean;
  volume?: number;
  onToggleMute?: () => void;
  onVolumeChange?: (vol: number) => void;
}

export function ParticipantTile({
  participant,
  avatarSrc,
  isSpeaking = false,
  isMuted = false,
  volume = 1,
  onToggleMute,
  onVolumeChange,
}: ParticipantTileProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const locallyMuted = !participant.isLocal && (isMuted || Boolean(participant.mutedByMe));
  const effectiveVol = locallyMuted ? 0 : volume;
  const statusIcons = participantStatusIcons(participant, locallyMuted);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuAnchorRef.current && !menuAnchorRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [menuOpen]);

  const handleMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape' && menuOpen) {
      e.stopPropagation();
      setMenuOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div
      className={`participant-tile ${isSpeaking ? 'speaking' : ''} ${menuOpen ? 'is-menu-open' : ''}`.trim()}
      data-speaking={isSpeaking ? 'true' : undefined}
    >
      <div className="participant-tile-center">
        <Avatar
          src={avatarSrc}
          name={participant.name || '?'}
          className="participant-tile-avatar"
        />
      </div>

      {statusIcons.length > 0 && (
        <div className="participant-tile-statuses">
          {statusIcons.map((icon) => (
            <span
              key={icon.key}
              className={`participant-status-icon is-${icon.key}`}
              role="img"
              aria-label={icon.label}
              title={icon.label}
            >
              {renderStatusGlyph(icon.key)}
            </span>
          ))}
        </div>
      )}

      <div className="participant-tile-name-pill">
        <span className="participant-tile-name">
          {participant.name}
          {participant.isLocal ? ' (Tú)' : ''}
        </span>
      </div>

      {!participant.isLocal && (
        <div
          className="participant-tile-menu-anchor"
          ref={menuAnchorRef}
          onKeyDown={handleMenuKeyDown}
        >
          <button
            ref={triggerRef}
            type="button"
            className={`participant-tile-menu-btn ${menuOpen ? 'active' : ''}`.trim()}
            aria-label={`Opciones de ${participant.name}`}
            title={`Opciones de ${participant.name}`}
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>

          {menuOpen && (
            <div
              className="participant-tile-menu"
              role="dialog"
              aria-label={`Opciones de ${participant.name}`}
            >
              <button
                type="button"
                className={`participant-menu-mute ${locallyMuted ? 'is-off' : ''}`.trim()}
                onClick={() => onToggleMute?.()}
              >
                {locallyMuted ? (
                  <VolumeX size={15} aria-hidden="true" />
                ) : (
                  <Volume2 size={15} aria-hidden="true" />
                )}
                <span>{locallyMuted ? 'Activar sonido localmente' : 'Silenciar localmente'}</span>
              </button>

              <label className="participant-menu-volume">
                <span className="participant-menu-volume-head">
                  <span>Volumen</span>
                  <span className={isBoosted(effectiveVol) ? 'is-boosted' : undefined}>
                    {sliderPercent(effectiveVol)}%
                  </span>
                </span>
                <VolumeSlider
                  value={effectiveVol}
                  max={VOICE_SLIDER_MAX}
                  onChange={(v) => onVolumeChange?.(v)}
                  label={`Volumen de ${participant.name}`}
                />
                {isBoosted(effectiveVol) && (
                  <small className="participant-menu-volume-hint">Amplificado: puede distorsionar</small>
                )}
              </label>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
