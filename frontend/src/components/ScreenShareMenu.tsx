import { useEffect, useRef, useState } from 'react';
import { Info, MonitorOff, MonitorUp } from 'lucide-react';
import { getScreenShareProfile, type ScreenShareQuality } from '../utils/voiceConfig.js';
import { exceedsSuggestion, type ScreenShareSuggestion } from '../utils/screenShareSuggestion.js';

export interface ScreenShareSettings {
  quality: ScreenShareQuality;
  gameMode: boolean;
  systemAudio: boolean;
}

export const DEFAULT_SCREEN_SHARE_SETTINGS: ScreenShareSettings = {
  quality: '720p30',
  gameMode: false,
  systemAudio: true,
};

export const SCREEN_SHARE_SETTINGS_KEY = 'discord2.screenShareSettings';

/** «720p 60fps (6 Mbps)»: the bitrate comes from the profile, so labels never drift. */
function qualityLabel(value: ScreenShareQuality, suffix = ''): string {
  const p = getScreenShareProfile(value);
  const mbps = (p.maxBitrate / 1_000_000).toLocaleString('es', { maximumFractionDigits: 1 });
  return `${p.height}p ${p.frameRate}fps (${mbps} Mbps)${suffix}`;
}

export const SCREEN_SHARE_QUALITY_OPTIONS: { value: ScreenShareQuality; label: string }[] = [
  { value: '720p30', label: qualityLabel('720p30') },
  { value: '720p60', label: qualityLabel('720p60', ' · juegos') },
  { value: '1080p30', label: qualityLabel('1080p30') },
  { value: '1080p60', label: qualityLabel('1080p60') },
  { value: '1080p60hq', label: qualityLabel('1080p60hq', ' · alta, 1 espectador') },
];

export function loadScreenShareSettings(): ScreenShareSettings {
  try {
    const raw = window.localStorage.getItem(SCREEN_SHARE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SCREEN_SHARE_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ScreenShareSettings>;
    const quality = SCREEN_SHARE_QUALITY_OPTIONS.some((o) => o.value === parsed.quality)
      ? (parsed.quality as ScreenShareQuality)
      : DEFAULT_SCREEN_SHARE_SETTINGS.quality;
    return {
      quality,
      gameMode:
        typeof parsed.gameMode === 'boolean' ? parsed.gameMode : DEFAULT_SCREEN_SHARE_SETTINGS.gameMode,
      systemAudio:
        typeof parsed.systemAudio === 'boolean'
          ? parsed.systemAudio
          : DEFAULT_SCREEN_SHARE_SETTINGS.systemAudio,
    };
  } catch {
    return { ...DEFAULT_SCREEN_SHARE_SETTINGS };
  }
}

/** True when the user already chose (and saved) screen-share options in this browser. */
export function hasSavedScreenShareSettings(): boolean {
  try {
    return window.localStorage.getItem(SCREEN_SHARE_SETTINGS_KEY) !== null;
  } catch {
    return false;
  }
}

export function saveScreenShareSettings(settings: ScreenShareSettings): void {
  try {
    window.localStorage.setItem(SCREEN_SHARE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage unavailable (private mode, quota): the settings just are not remembered.
  }
}

/** Short summary such as "1080p60 · juego · sin audio". */
export function summarizeScreenShareSettings(s: ScreenShareSettings): string {
  const parts: string[] = [s.quality.replace('hq', ' alta')];
  if (s.gameMode) parts.push('juego');
  if (!s.systemAudio) parts.push('sin audio');
  return parts.join(' · ');
}

const FOCUSABLE = 'select, input, button:not([disabled])';

export function ScreenShareMenu({
  sharing,
  disabled = false,
  settings,
  onChange,
  onStart,
  onStop,
  onChooseOther,
  suggestion = null,
}: {
  sharing: boolean;
  disabled?: boolean;
  settings: ScreenShareSettings;
  onChange: (next: ScreenShareSettings) => void;
  onStart: () => void;
  onStop: () => void;
  /**
   * Linux desktop app: the system remembers the screen shared last time and starts it without asking;
   * this offers «Elegir otra pantalla» (shows the system dialog again).
   */
  onChooseOther?: () => void;
  /** Hardware-based ceiling (Steam Deck, screens under 1080p): shown as a short notice. */
  suggestion?: ScreenShareSuggestion | null;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const summary = summarizeScreenShareSettings(settings);
  const overSuggestion = exceedsSuggestion(settings.quality, suggestion);

  // Never leave the menu open while sharing or disabled: the settings are locked then.
  useEffect(() => {
    if (sharing || disabled) setOpen(false);
  }, [sharing, disabled]);

  useEffect(() => {
    if (!open) return;
    popoverRef.current?.querySelector<HTMLElement>('select')?.focus();
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (e.key === 'Tab' && popoverRef.current) {
      // Keep Tab inside the popover while it is open.
      const items = Array.from(popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  return (
    <div className="screen-share-anchor" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`control-btn ${sharing ? 'active' : ''}`}
        disabled={disabled}
        aria-haspopup={sharing ? undefined : 'dialog'}
        aria-expanded={sharing ? undefined : open}
        aria-label={
          disabled
            ? 'Deteniendo transmisión'
            : sharing
              ? 'Dejar de compartir'
              : `Compartir pantalla ${summary}`
        }
        title={
          disabled
            ? 'Deteniendo la transmisión anterior…'
            : sharing
              ? 'Dejar de compartir'
              : `Compartir pantalla (${summary})`
        }
        onClick={() => (sharing ? onStop() : setOpen((v) => !v))}
      >
        {sharing ? <MonitorOff size={18} /> : <MonitorUp size={18} />}
        <span>{disabled ? 'Deteniendo…' : sharing ? 'Dejar de compartir' : 'Compartir pantalla'}</span>
        {!sharing && !disabled && <small className="screen-share-summary">{summary}</small>}
      </button>
      {open && !sharing && (
        <div
          className="screen-share-popover"
          role="dialog"
          aria-label="Opciones para compartir pantalla"
          ref={popoverRef}
        >
          <label className="screen-share-field">
            <span>Calidad</span>
            <select
              value={settings.quality}
              onChange={(e) => onChange({ ...settings, quality: e.target.value as ScreenShareQuality })}
              aria-label="Calidad de transmisión de pantalla"
            >
              {SCREEN_SHARE_QUALITY_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          {suggestion && (
            <div
              className={`screen-share-hint${overSuggestion ? ' is-over' : ''}`}
              data-reason={suggestion.reason}
            >
              <Info size={16} aria-hidden="true" />
              <div>
                <p>{suggestion.message}</p>
                {overSuggestion && (
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    onClick={() => onChange({ ...settings, quality: suggestion.quality })}
                  >
                    Usar {suggestion.quality.replace(/^(\d+p)(\d+)$/, '$1 $2fps')}
                  </button>
                )}
              </div>
            </div>
          )}
          <label className="screen-share-check">
            <input
              type="checkbox"
              checked={settings.gameMode}
              onChange={(e) => onChange({ ...settings, gameMode: e.target.checked })}
            />
            <span>
              Modo juego
              <small>Prioriza la fluidez (juegos, vídeo) sobre la nitidez del texto.</small>
            </span>
          </label>
          <label className="screen-share-check">
            <input
              type="checkbox"
              checked={settings.systemAudio}
              onChange={(e) => onChange({ ...settings, systemAudio: e.target.checked })}
            />
            <span>Compartir audio del sistema</span>
          </label>
          <button
            type="button"
            className="btn-primary btn-sm screen-share-confirm"
            onClick={() => {
              setOpen(false);
              onStart();
            }}
          >
            Compartir
          </button>
          {onChooseOther && (
            <button
              type="button"
              className="btn-ghost btn-sm screen-share-choose-other"
              onClick={() => {
                setOpen(false);
                onChooseOther();
              }}
            >
              Elegir otra pantalla
            </button>
          )}
        </div>
      )}
    </div>
  );
}
