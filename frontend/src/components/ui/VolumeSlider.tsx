import type { CSSProperties } from 'react';
import { formatGainDb, isBoosted, sliderPercent } from '../../utils/volumeCurve.js';

export interface VolumeSliderProps {
  /** Slider position (1 = 100 %), see `utils/volumeCurve.ts`. */
  value: number;
  onChange: (value: number) => void;
  /** 1 for plain volumes, `VOICE_SLIDER_MAX` (2) for voices with a boost zone. */
  max?: number;
  label: string;
  className?: string;
  disabled?: boolean;
  /** Show the percentage next to the slider. */
  showValue?: boolean;
}

/**
 * Volume slider shared by voices, call master, playlist, effects and stickers. Values are
 * positions on the perceptual curve; with `max > 1` the part above 100 % is drawn as a
 * warning-coloured zone with a notch at 100 %, and the value turns to the warning colour.
 */
export function VolumeSlider({
  value,
  onChange,
  max = 1,
  label,
  className,
  disabled,
  showValue = false,
}: VolumeSliderProps) {
  const percent = sliderPercent(value);
  const boostable = max > 1;
  const boosted = boostable && isBoosted(value);
  const valueText = `${percent}%${boosted ? ' (amplificado)' : ''}`;
  const style = boostable ? ({ '--boost-start': `${(1 / max) * 100}%` } as CSSProperties) : undefined;
  const classes = [
    'volume-slider',
    boostable ? 'has-boost' : '',
    boosted ? 'is-boosted' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const input = (
    <input
      type="range"
      min={0}
      max={max}
      step={0.05}
      value={Math.min(max, Math.max(0, value))}
      onChange={(e) => onChange(Number(e.target.value))}
      className={classes}
      style={style}
      aria-label={label}
      aria-valuetext={valueText}
      title={`${label}: ${percent}% (${formatGainDb(value)})${boosted ? ' · amplificado' : ''}`}
      disabled={disabled}
    />
  );

  if (!showValue) return input;
  return (
    <span className="volume-slider-row">
      {input}
      <output className={`volume-slider-value${boosted ? ' is-boosted' : ''}`} aria-hidden="true">
        {percent}%
      </output>
    </span>
  );
}
