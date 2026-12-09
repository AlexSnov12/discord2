import { describe, expect, it } from 'vitest';
import {
  RANGE_DB,
  TAIL,
  VOICE_MAX_GAIN,
  VOICE_SLIDER_MAX,
  clampSlider,
  formatGainDb,
  gainToSlider,
  isBoosted,
  sliderPercent,
  sliderToGain,
  youtubeVolumeFromGain,
} from '../src/utils/volumeCurve.js';

const db = (g: number) => 20 * Math.log10(g);

describe('curva perceptual de volumen', () => {
  it('fija los puntos clave: silencio, 100 % y el máximo amplificado', () => {
    expect(sliderToGain(0)).toBe(0);
    expect(sliderToGain(1)).toBeCloseTo(1, 10);
    expect(sliderToGain(VOICE_SLIDER_MAX)).toBeCloseTo(VOICE_MAX_GAIN, 10);
    expect(sliderToGain(0.5)).toBeCloseTo(10 ** (-RANGE_DB / 2 / 20), 10);
  });

  it('es monótona y cada tramo igual del deslizador cambia lo mismo en dB (sin saltos al silencio)', () => {
    let prev = -1;
    for (let p = 0; p <= VOICE_SLIDER_MAX + 1e-9; p += 0.01) {
      const g = sliderToGain(p);
      expect(g).toBeGreaterThan(prev);
      prev = g;
    }
    // Same dB step for each 10 % between TAIL and 100 %.
    const step = db(sliderToGain(0.9)) - db(sliderToGain(0.8));
    expect(db(sliderToGain(0.3)) - db(sliderToGain(0.2))).toBeCloseTo(step, 6);
    expect(step).toBeCloseTo(RANGE_DB / 10, 6);
    // The tail fades continuously to zero.
    expect(sliderToGain(TAIL)).toBeCloseTo(sliderToGain(TAIL + 1e-9), 6);
    expect(sliderToGain(TAIL / 2)).toBeCloseTo(sliderToGain(TAIL) / 2, 10);
  });

  it('a diferencia de la escala lineal, el 10 % ya suena bajo y el 50 % no está casi a tope', () => {
    expect(db(sliderToGain(0.5))).toBeLessThan(-15);
    expect(db(sliderToGain(0.1))).toBeLessThan(-30);
    expect(sliderToGain(0.1)).toBeGreaterThan(0);
  });

  it('gainToSlider invierte sliderToGain en todo el recorrido', () => {
    for (let p = 0; p <= VOICE_SLIDER_MAX + 1e-9; p += 0.05) {
      expect(gainToSlider(sliderToGain(p))).toBeCloseTo(p, 6);
    }
    expect(gainToSlider(0)).toBe(0);
    expect(gainToSlider(Number.NaN)).toBe(1);
    expect(gainToSlider(99)).toBeCloseTo(VOICE_SLIDER_MAX, 6);
  });

  it('mapea la ganancia a la escala 0–100 entera de YouTube sin redondear a silencio', () => {
    expect(youtubeVolumeFromGain(0)).toBe(0);
    expect(youtubeVolumeFromGain(1)).toBe(100);
    expect(youtubeVolumeFromGain(2)).toBe(100);
    expect(youtubeVolumeFromGain(sliderToGain(0.01))).toBe(1);
    expect(youtubeVolumeFromGain(sliderToGain(0.5))).toBe(10);
  });

  it('formatea porcentajes, zona amplificada y dB', () => {
    expect(sliderPercent(1.5)).toBe(150);
    expect(isBoosted(1)).toBe(false);
    expect(isBoosted(1.05)).toBe(true);
    expect(formatGainDb(1)).toBe('0 dB');
    expect(formatGainDb(0)).toBe('silencio');
    expect(formatGainDb(2)).toBe('+10 dB');
    expect(formatGainDb(0.5)).toBe('−20 dB');
    expect(clampSlider('x', 1, 0.7)).toBe(0.7);
    expect(clampSlider(5, 2)).toBe(2);
  });
});
