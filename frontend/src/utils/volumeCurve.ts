/**
 * Shared perceptual volume curve for every volume slider of the app (voices, call master,
 * playlist, effects and sticker sounds).
 *
 * Sliders store a *position* (0 = silence, 1 = 100 %, up to {@link VOICE_SLIDER_MAX} for the
 * voice boost zone); audio code converts it to a linear *gain* with {@link sliderToGain}.
 *
 * - 0..1 maps to a dB scale ({@link RANGE_DB} dB of travel), so each step of the slider sounds
 *   like the same change in loudness. Below {@link TAIL} the curve fades linearly to true
 *   silence so the very bottom never jumps straight to nothing.
 * - Above 1 (only voice sliders) it keeps rising in dB up to {@link VOICE_MAX_GAIN}× at
 *   {@link VOICE_SLIDER_MAX}. That zone needs real gain (Web Audio `GainNode` / native mixer)
 *   plus a limiter; `HTMLMediaElement.volume` caps at 1.
 */

/** dB covered by positions 0..1 (−40 dB at the bottom, 0 dB at 100 %). */
export const RANGE_DB = 40;
/** Below this position the curve goes linearly to 0 instead of continuing in dB. */
export const TAIL = 0.05;
/** Top of the voice sliders (shown as 200 %). */
export const VOICE_SLIDER_MAX = 2;
/** Linear gain at {@link VOICE_SLIDER_MAX} (≈ +9.5 dB). */
export const VOICE_MAX_GAIN = 3;

const BOOST_DB = 20 * Math.log10(VOICE_MAX_GAIN);
const dbToGain = (db: number) => 10 ** (db / 20);
const TAIL_GAIN = dbToGain((TAIL - 1) * RANGE_DB);

const finite = (n: unknown, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? n : fallback;

/** Clamps a slider position to `0..max`, mapping garbage to `fallback`. */
export function clampSlider(pos: unknown, max = 1, fallback = 1): number {
  return Math.min(max, Math.max(0, finite(pos, fallback)));
}

/** Slider position → linear gain (0 at 0, 1 at 1, {@link VOICE_MAX_GAIN} at {@link VOICE_SLIDER_MAX}). */
export function sliderToGain(pos: number): number {
  const p = clampSlider(pos, VOICE_SLIDER_MAX, 0);
  if (p <= 0) return 0;
  if (p < TAIL) return TAIL_GAIN * (p / TAIL);
  if (p <= 1) return dbToGain((p - 1) * RANGE_DB);
  return dbToGain(((p - 1) / (VOICE_SLIDER_MAX - 1)) * BOOST_DB);
}

/** Inverse of {@link sliderToGain} (used to migrate volumes stored as linear gain). */
export function gainToSlider(gain: number): number {
  const g = Math.min(VOICE_MAX_GAIN, Math.max(0, finite(gain, 1)));
  if (g <= 0) return 0;
  if (g < TAIL_GAIN) return (g / TAIL_GAIN) * TAIL;
  const db = 20 * Math.log10(g);
  if (g <= 1) return 1 + db / RANGE_DB;
  return 1 + (db / BOOST_DB) * (VOICE_SLIDER_MAX - 1);
}

/**
 * YouTube's iframe API only takes an integer 0..100 that it applies linearly: map the gain onto
 * it, never rounding a non-silent position down to 0.
 */
export function youtubeVolumeFromGain(gain: number): number {
  const g = Math.min(1, Math.max(0, finite(gain, 0)));
  if (g <= 0) return 0;
  return Math.max(1, Math.min(100, Math.round(g * 100)));
}

/** Position as the percentage shown next to a slider (`1` → `100`). */
export function sliderPercent(pos: number): number {
  return Math.round(clampSlider(pos, VOICE_SLIDER_MAX, 0) * 100);
}

/** True when a voice slider is in the boost zone (above 100 %). */
export function isBoosted(pos: number): boolean {
  return sliderPercent(pos) > 100;
}

/** Gain in dB for the tooltips ("+6 dB", "−12 dB", "silencio"). */
export function formatGainDb(pos: number): string {
  const g = sliderToGain(pos);
  if (g <= 0) return 'silencio';
  const db = Math.round(20 * Math.log10(g));
  if (db === 0) return '0 dB';
  return db > 0 ? `+${db} dB` : `−${Math.abs(db)} dB`;
}
