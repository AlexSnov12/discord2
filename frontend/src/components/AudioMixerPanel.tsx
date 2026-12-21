import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { updateListeningPrefs, useListeningPrefs } from '../utils/listeningPrefs.js';
import { getFeedbackPrefs, setFeedbackPrefs, subscribeFeedbackPrefs } from '../utils/feedback.js';
import {
  getStickerSoundPrefs,
  setStickerSoundPrefs,
  subscribeStickerSoundPrefs,
} from '../utils/stickerSound.js';
import { getMicLevelSource, subscribeMicLevelSource } from '../utils/micProcessor.js';
import { isBoosted, sliderPercent, VOICE_SLIDER_MAX } from '../utils/volumeCurve.js';
import { useWindowsUiVisible } from '../utils/windowVisibility.js';

interface MixerRowProps {
  id: string;
  label: string;
  hint?: string;
  value: number;
  max?: number;
  onChange: (value: number) => void;
}

function MixerRow({ id, label, hint, value, max = 1, onChange }: MixerRowProps) {
  const boosted = max > 1 && isBoosted(value);
  return (
    <div className="mixer-row" data-source={id}>
      <div className="mixer-row-head">
        <span className="mixer-row-label">{label}</span>
        <output className={`mixer-row-value${boosted ? ' is-boosted' : ''}`} aria-hidden="true">
          {sliderPercent(value)}%
        </output>
      </div>
      <VolumeSlider label={label} value={value} max={max} onChange={onChange} />
      {hint && <small className="mixer-row-hint">{hint}</small>}
    </div>
  );
}

/** Polls the registered microphone level source (~12 times per second) while mounted. */
function useMicLevel(): number | null {
  const source = useSyncExternalStore(subscribeMicLevelSource, getMicLevelSource, getMicLevelSource);
  const visible = useWindowsUiVisible();
  const [level, setLevel] = useState<number | null>(null);
  const shown = useRef(0);

  useEffect(() => {
    if (!source || !visible) {
      setLevel(null);
      shown.current = 0;
      return;
    }
    let cancelled = false;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const peak = await source();
        if (cancelled) return;
        // Fast rise, slow fall, like a VU meter.
        shown.current = peak >= shown.current ? peak : Math.max(peak, shown.current * 0.7);
        setLevel(shown.current);
      } catch {
        /* engine busy: keep the last value */
      } finally {
        busy = false;
      }
    };
    void tick();
    const t = setInterval(() => void tick(), 80);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [source, visible]);

  return level;
}

/** Level bar: dB scale (−60..0 dBFS), warning colour when the mic is close to clipping. */
export function MicLevelMeter() {
  const level = useMicLevel();
  if (level === null) {
    return <p className="mixer-row-hint">El medidor se activa cuando estás en una llamada.</p>;
  }
  const db = level > 0 ? 20 * Math.log10(level) : -Infinity;
  const fill = Math.max(0, Math.min(1, (db + 60) / 60));
  const hot = db > -3;
  return (
    <div
      className={`mic-meter${hot ? ' is-hot' : ''}`}
      role="meter"
      aria-label="Nivel de tu micrófono"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fill * 100)}
      aria-valuetext={Number.isFinite(db) ? `${Math.round(db)} dB` : 'silencio'}
    >
      <span className="mic-meter-fill" style={{ width: `${fill * 100}%` }} />
    </div>
  );
}

/**
 * Small mixer: one fader per source (each with its own gain node in the browser and in the
 * native engine), plus your microphone's input gain and level. Used in Settings › Audio and
 * in the call bar's "Mezcla" popover. Applies at once.
 */
export function AudioMixerPanel({ compact = false }: { compact?: boolean }) {
  const prefs = useListeningPrefs();
  const feedbackPrefs = useSyncExternalStore(subscribeFeedbackPrefs, getFeedbackPrefs, getFeedbackPrefs);
  const stickerPrefs = useSyncExternalStore(subscribeStickerSoundPrefs, getStickerSoundPrefs, getStickerSoundPrefs);

  return (
    <div className={`audio-mixer${compact ? ' is-compact' : ''}`}>
      <div className="audio-mixer-group" role="group" aria-label="Lo que oyes">
        <MixerRow
          id="voices"
          label="Voces"
          hint={compact ? undefined : 'Todas las personas; cada una tiene además su volumen en su tarjeta.'}
          value={prefs.voiceMaster}
          max={VOICE_SLIDER_MAX}
          onChange={(voiceMaster) => updateListeningPrefs({ voiceMaster })}
        />
        <MixerRow
          id="streams"
          label="Transmisiones"
          hint={compact ? undefined : 'Audio de las pantallas compartidas; cada una tiene su volumen propio.'}
          value={prefs.streamMaster}
          max={VOICE_SLIDER_MAX}
          onChange={(streamMaster) => updateListeningPrefs({ streamMaster })}
        />
        <MixerRow
          id="playlist"
          label="Playlist"
          value={prefs.playlistVolume}
          onChange={(playlistVolume) => updateListeningPrefs({ playlistVolume })}
        />
        <MixerRow
          id="effects"
          label="Efectos de la app"
          value={feedbackPrefs.volume}
          onChange={(volume) => setFeedbackPrefs({ ...feedbackPrefs, volume })}
        />
        <MixerRow
          id="stickers"
          label="Stickers y reacciones"
          value={stickerPrefs.muted ? 0 : stickerPrefs.volume}
          onChange={(volume) => setStickerSoundPrefs({ muted: false, volume })}
        />
      </div>

      <div className="audio-mixer-group audio-mixer-mic" role="group" aria-label="Tu micrófono">
        <MixerRow
          id="mic"
          label="Tu micrófono (ganancia de entrada)"
          hint={compact ? undefined : 'Lo que oyen los demás de ti; no cambia lo que oyes tú.'}
          value={prefs.micGain}
          max={VOICE_SLIDER_MAX}
          onChange={(micGain) => updateListeningPrefs({ micGain })}
        />
        <MicLevelMeter />
      </div>
    </div>
  );
}
