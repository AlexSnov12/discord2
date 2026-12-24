// @ts-expect-error -- Node built-in; the frontend has no @types/node. Tests run from frontend/.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createRnnoise } from '../src/utils/rnnoiseWasm.js';
import { NOISE_INTENSITY_DB, VoiceCleaner, type FrameDenoiser } from '../src/utils/voiceCleaner.js';
import {
  DEFAULT_AUDIO_SETTINGS,
  browserNoiseSuppression,
  loadAudioSettings,
  noiseAttenuationDb,
} from '../src/utils/audioSettings.js';
import { toNativeAudioSettings } from '../src/utils/nativeBridge.js';

const RATE = 48000;

function run(cleaner: VoiceCleaner, x: Float32Array): Float32Array {
  const out = new Float32Array(x.length);
  for (let i = 0; i + 128 <= x.length; i += 128) cleaner.process(x.subarray(i, i + 128), out.subarray(i, i + 128));
  return out;
}

const rms = (x: Float32Array, a = 0, z = x.length) => {
  let s = 0;
  for (let i = a; i < z; i++) s += x[i]! * x[i]!;
  return Math.sqrt(s / (z - a));
};

function tone(seconds: number, amp: number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => amp * Math.sin((2 * Math.PI * 220 * i) / RATE));
}

function noise(seconds: number, amp: number): Float32Array {
  let seed = 7;
  return Float32Array.from({ length: Math.round(seconds * RATE) }, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return amp * (seed / 0x7fffffff - 0.5) * 2;
  });
}

const identity: FrameDenoiser = () => 1;
const silencer: FrameDenoiser = (f) => {
  f.fill(0);
  return 0;
};

describe('VoiceCleaner', () => {
  it('passes the signal through with a fixed latency under one frame', () => {
    const c = new VoiceCleaner(identity, { attenuationDb: 28, gate: false }, 0);
    expect(c.latency).toBe(448);
    const x = tone(0.5, 0.3);
    const y = run(c, x);
    const d = c.latency;
    for (let i = 2000; i < 20000; i += 997) expect(y[i + d]).toBeCloseTo(x[i]!, 5);
  });

  it('never lowers anything more than the attenuation limit', () => {
    const x = noise(1, 0.1);
    for (const db of [NOISE_INTENSITY_DB.suave, NOISE_INTENSITY_DB.media]) {
      const y = run(new VoiceCleaner(silencer, { attenuationDb: db, gate: false }), x);
      const ratio = 20 * Math.log10(rms(y, RATE / 2) / rms(x, RATE / 2));
      expect(ratio).toBeCloseTo(-db, 0);
    }
    const unlimited = run(new VoiceCleaner(silencer, { attenuationDb: Infinity, gate: false }), x);
    expect(rms(unlimited)).toBe(0);
  });

  it('gate: lowers the background between phrases and opens at once for the voice', () => {
    // 1 s of voice (identity, speech probability 1), 1 s of background (denoiser output kept
    // at −40 dB, probability 0), then voice again.
    let frame = 0;
    const den: FrameDenoiser = (f) => {
      const voiced = frame < 100 || frame >= 200;
      frame++;
      if (!voiced) for (let i = 0; i < f.length; i++) f[i]! *= 0.01;
      return voiced ? 1 : 0;
    };
    const x = new Float32Array(3 * RATE);
    x.set(tone(1, 0.2), 0);
    x.set(noise(1, 0.3), RATE);
    x.set(tone(1, 0.2), 2 * RATE);
    const open = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: false }), x);
    frame = 0;
    const gated = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: true }), x);
    // End of the pause (after the 200 ms hold and the release): at least 12 dB lower.
    const a = Math.round(1.6 * RATE), z = Math.round(1.95 * RATE);
    expect(20 * Math.log10(rms(gated, a, z) / rms(open, a, z))).toBeLessThan(-12);
    // Voice right after the pause (first 20 ms) is not chopped.
    const v0 = 2 * RATE + 960, v1 = v0 + 960;
    expect(rms(gated, v0, v1)).toBeGreaterThan(rms(open, v0, v1) * 0.7);
  });

  it('gate: a loud click with no speech probability does not open it (A4)', () => {
    // 1 s of voice, then a pause with a click as loud as the voice every 150 ms (probability 0.05).
    let frame = 0;
    const den: FrameDenoiser = (f) => {
      const i = frame++;
      if (i < 100) return 1;
      const click = i % 15 === 0;
      if (!click) for (let k = 0; k < f.length; k++) f[k]! *= 0.01;
      return click ? 0.05 : 0;
    };
    const x = new Float32Array(3 * RATE);
    x.set(tone(1, 0.2), 0);
    x.set(noise(2, 0.3), RATE);
    const y = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: true }), x);
    frame = 0;
    const open = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: false }), x);
    // Well after the voice: the clicks stay down instead of opening the gate for 200 ms each.
    const a = Math.round(1.8 * RATE), z = Math.round(2.9 * RATE);
    expect(20 * Math.log10(rms(y, a, z) / rms(open, a, z))).toBeLessThan(-10);
  });

  it('«Sitio con gente»: a voice 18 dB under yours does not hold the gate open', () => {
    // Your voice for 1 s, then someone else talking 18 dB quieter (speech probability 1).
    const den: FrameDenoiser = () => 1;
    const x = new Float32Array(3 * RATE);
    x.set(tone(1, 0.2), 0);
    x.set(tone(2, 0.2 * 10 ** (-18 / 20)), RATE);
    const a = Math.round(2.2 * RATE), z = Math.round(2.9 * RATE);
    const normal = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: true }), x);
    expect(rms(normal, a, z)).toBeCloseTo(rms(x, a, z), 2);
    const crowded = run(new VoiceCleaner(den, { attenuationDb: Infinity, gate: true, crowded: true }), x);
    expect(20 * Math.log10(rms(crowded, a, z) / rms(x, a, z))).toBeLessThan(-20);
    // Switching it off live opens it again.
    const c = new VoiceCleaner(den, { attenuationDb: Infinity, gate: true, crowded: true });
    run(c, x);
    c.setOptions({ crowded: false });
    const back = run(c, x.subarray(RATE));
    expect(rms(back, RATE, 2 * RATE - 1000)).toBeGreaterThan(rms(x, 2 * RATE, 3 * RATE - 1000) * 0.9);
  });

  it('options change live', () => {
    const c = new VoiceCleaner(silencer, { attenuationDb: 18, gate: false });
    const x = noise(0.5, 0.1);
    run(c, x);
    c.setOptions({ attenuationDb: 45 });
    const y = run(c, x);
    expect(20 * Math.log10(rms(y, RATE / 4) / rms(x, RATE / 4))).toBeCloseTo(-45, 0);
  });
});

describe('RNNoise WebAssembly loader', () => {
  it('denoises 10 ms frames and reports a speech probability', async () => {
    const wasm: Uint8Array<ArrayBuffer> = readFileSync('public/rnnoise/rnnoise.wasm');
    const rn = await createRnnoise(wasm);
    const x = noise(1, 0.05);
    const frame = new Float32Array(480);
    let inE = 0, outE = 0;
    for (let i = 0; i + 480 <= x.length; i += 480) {
      frame.set(x.subarray(i, i + 480));
      const vad = rn.process(frame);
      expect(vad).toBeGreaterThanOrEqual(0);
      expect(vad).toBeLessThanOrEqual(1);
      if (i > RATE / 2) {
        inE += rms(x, i, i + 480) ** 2;
        outE += rms(frame) ** 2;
      }
    }
    expect(10 * Math.log10(outE / inE)).toBeLessThan(-10); // white noise is not speech
    rn.destroy();
    expect(rn.process(frame)).toBe(0);
  });
});

describe('noise suppression settings', () => {
  it('intensity defaults to «media» and is validated', () => {
    expect(DEFAULT_AUDIO_SETTINGS.noiseIntensity).toBe('media');
    window.localStorage.setItem('discord2.audioSettings', JSON.stringify({ noiseIntensity: 'fuerte' }));
    expect(loadAudioSettings().noiseIntensity).toBe('fuerte');
    window.localStorage.setItem('discord2.audioSettings', JSON.stringify({ noiseIntensity: 'maxima' }));
    expect(loadAudioSettings().noiseIntensity).toBe('media');
    expect(noiseAttenuationDb({ noiseIntensity: 'suave' })).toBe(NOISE_INTENSITY_DB.suave);
  });

  it('the browser suppression steps aside while the AI one runs', () => {
    expect(browserNoiseSuppression({ noiseSuppression: true, rnnoiseEnabled: false })).toBe(true);
    expect(browserNoiseSuppression({ noiseSuppression: true, rnnoiseEnabled: true })).toBe(false);
    expect(browserNoiseSuppression({ noiseSuppression: false, rnnoiseEnabled: false })).toBe(false);
  });

  it('the native engine gets the attenuation limit', () => {
    expect(toNativeAudioSettings({ ...DEFAULT_AUDIO_SETTINGS, noiseIntensity: 'suave' }).ai_attenuation_db).toBe(
      NOISE_INTENSITY_DB.suave,
    );
  });
});
