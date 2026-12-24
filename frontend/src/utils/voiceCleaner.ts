/**
 * Microphone voice cleaner around a frame-based AI denoiser (RNNoise in the browser and on
 * Android). Pure DSP, no Web Audio: the AudioWorklet (`voiceCleanerWorklet.ts`) feeds it
 * 128-sample render quanta, and the tests feed it whole signals.
 *
 *   input → [10 ms frames] → denoiser (+ its voice probability)
 *         → attenuation limit: mixes back a little of the original (`attenuationDb` under it)
 *         → voice gate: lowers what is left between phrases (keyed on the voice probability
 *           and on the level of the user's own voice, so far-away voices do not open it)
 *         → output, with a fixed latency just under one frame (448 samples in a worklet).
 *
 * Why the limit: a denoiser at full strength (RNNoise suppresses down to −∞) leaves the
 * voice "robotic" and makes the background pump between syllables. Letting 20-30 dB of the
 * original through keeps the room sound natural, and the gate takes care of the pauses.
 */

export const VOICE_CLEANER_FRAME = 480;

/** Name the AudioWorklet registers (`voiceCleanerWorklet.ts`). */
export const VOICE_CLEANER_WORKLET = 'discord2-voice-cleaner';

/** Denoises one 480-sample frame (48 kHz, −1…1) in place; returns its speech probability. */
export type FrameDenoiser = (frame: Float32Array) => number;

export interface VoiceCleanerOptions {
  /** Most the denoiser may lower anything, in dB (`Infinity` = no limit). */
  attenuationDb: number;
  /** Voice gate between phrases. */
  gate: boolean;
  /** «Sitio con gente»: stricter gate that only opens for a voice almost as loud as yours. */
  crowded?: boolean;
}

/** Intensity presets of «Supresión de ruido IA» (attenuation limit in dB). */
export const NOISE_INTENSITY_DB = { suave: 14, media: 22, fuerte: 32 } as const;
export type NoiseIntensity = keyof typeof NOISE_INTENSITY_DB;

const dbToGain = (db: number) => (Number.isFinite(db) ? 10 ** (-db / 20) : 0);

/** Voice gate tuning (per 10 ms frame), measured on the test set (docs/pruebas-supresion-ruido.md). */
export interface GateTuning {
  /** Speech probability that opens the gate, and the lower one that keeps it open. */
  vadOpen: number;
  vadKeep: number;
  /** A voiced frame opens it only within this many dB of the user's own voice level. */
  belowVoiceDb: number;
  /**
   * Once open, speech keeps it open only within this many dB of the voice level (`Infinity`:
   * any speech, so quiet syllables are never chopped). Finite only in «Sitio con gente», where
   * the voices around would otherwise hold it open for good.
   */
  keepBelowVoiceDb: number;
  /** A frame this close to the voice level opens it even with a low speech probability… */
  loudDb: number;
  /**
   * …but not below this one: a keystroke or a knock next to the mic is as loud as the voice and
   * has almost no speech probability. 0.25 keeps the voice (cuts unchanged on the test set) and
   * lowers keyboard noise 1-2 dB more (docs/pruebas-supresion-ruido.md).
   */
  loudVad: number;
  /**
   * How fast the tracked voice level follows quieter voiced frames (per frame, in log steps).
   * 0.01 ≈ 1 s; slower keeps other people's voices from dragging it down during your pauses.
   */
  voiceLevelFall: number;
  /** Frames kept open after the last voiced one: word endings and short pauses. */
  holdFrames: number;
  /** Extra attenuation once closed (dB), reached by multiplying the gain per frame. */
  depthDb: number;
  releasePerFrame: number;
}

export const DEFAULT_GATE_TUNING: GateTuning = {
  vadOpen: 0.4,
  vadKeep: 0.3,
  belowVoiceDb: 20,
  keepBelowVoiceDb: Infinity,
  loudDb: 6,
  loudVad: 0.25,
  voiceLevelFall: 0.01,
  holdFrames: 20,
  depthDb: 15,
  releasePerFrame: 0.75,
};

/**
 * «Sitio con gente» (B3.1): opens only within 12 dB of your voice and stays open only within 15 dB,
 * closes 30 dB down, and your voice level barely follows quieter voices (≈ 10 s instead of 1 s), so
 * other people talking around you cannot hold it open. Measured with the test set: far voices
 * 15 dB under yours go from 1.6 to 6.5 dB of reduction, keyboard and street gain 1-4 dB, and cut
 * frames rise from ~1-3 % to ~2-4 % (docs/pruebas-supresion-ruido.md).
 */
export const CROWDED_GATE_TUNING: GateTuning = {
  ...DEFAULT_GATE_TUNING,
  belowVoiceDb: 12,
  keepBelowVoiceDb: 15,
  depthDb: 30,
  voiceLevelFall: 0.001,
};

/**
 * The user's voice level: rises fast and falls slowly on voiced frames, so it follows the
 * close (loud) voice and not the quieter voices of other people in the room.
 */
const VOICE_LEVEL_START = 0.03; // −30 dBFS
const VOICE_LEVEL_UP = 0.3;
const VOICE_LEVEL_MIN = 0.0056; // −45 dBFS
const VOICE_LEVEL_MAX = 0.25; // −12 dBFS

export class VoiceCleaner {
  private readonly denoise: FrameDenoiser;
  /** Delay of the denoiser output against its input (samples), to align the original. */
  private readonly denoiserDelay: number;
  private opts: VoiceCleanerOptions;

  private readonly frame = new Float32Array(VOICE_CLEANER_FRAME);
  private filled = 0;
  /** Original signal history (denoiser delay + one frame) for the attenuation limit. */
  private readonly dry: Float32Array;
  private dryPos = 0;
  /** Output FIFO (ring). */
  private readonly out: Float32Array;
  private outRead = 0;
  private outLen: number;
  /** Latency added by the framing (samples), not counting the denoiser's own delay. */
  readonly latency: number;

  private gain = 1;
  private open = true;
  private hold = 0;
  private voiceLevel = VOICE_LEVEL_START;
  private readonly baseTuning: GateTuning;
  private tuning: GateTuning;

  /**
   * @param denoiserDelay delay of `denoise`'s output (RNNoise: 480 samples).
   * @param quantum render quantum of the caller (128 in an AudioWorklet).
   */
  constructor(
    denoise: FrameDenoiser,
    opts: VoiceCleanerOptions,
    denoiserDelay = VOICE_CLEANER_FRAME,
    quantum = 128,
    tuning: GateTuning = DEFAULT_GATE_TUNING,
  ) {
    this.denoise = denoise;
    this.baseTuning = tuning;
    this.opts = { ...opts };
    this.tuning = this.pickTuning();
    this.denoiserDelay = denoiserDelay;
    this.dry = new Float32Array(denoiserDelay + VOICE_CLEANER_FRAME);
    // Pre-roll so the FIFO never runs dry: the most a frame can lag behind the quanta read
    // so far is 480 − gcd(quantum, 480) samples (448 with 128-sample quanta, 9.3 ms).
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    this.latency = VOICE_CLEANER_FRAME - gcd(quantum, VOICE_CLEANER_FRAME);
    this.outLen = this.latency;
    this.out = new Float32Array(this.outLen + VOICE_CLEANER_FRAME + quantum * 2);
  }


  setOptions(opts: Partial<VoiceCleanerOptions>): void {
    this.opts = { ...this.opts, ...opts };
    this.tuning = this.pickTuning();
  }

  /** «Sitio con gente» replaces the default tuning; a custom one (tests, bench) is kept as is. */
  private pickTuning(): GateTuning {
    return this.opts.crowded && this.baseTuning === DEFAULT_GATE_TUNING ? CROWDED_GATE_TUNING : this.baseTuning;
  }

  /** Streams `input` through; writes the same number of samples to `output`. */
  process(input: Float32Array, output: Float32Array): void {
    for (let i = 0; i < input.length; i++) {
      this.frame[this.filled++] = input[i]!;
      if (this.filled === VOICE_CLEANER_FRAME) {
        this.filled = 0;
        this.processFrame();
      }
    }
    const cap = this.out.length;
    for (let i = 0; i < output.length; i++) {
      if (this.outLen > 0) {
        output[i] = this.out[this.outRead]!;
        this.outRead = (this.outRead + 1) % cap;
        this.outLen--;
      } else {
        output[i] = 0;
      }
    }
  }

  private processFrame(): void {
    const n = VOICE_CLEANER_FRAME;
    const dryCap = this.dry.length;
    for (let i = 0; i < n; i++) this.dry[(this.dryPos + i) % dryCap] = this.frame[i]!;
    this.dryPos = (this.dryPos + n) % dryCap;

    const vad = this.denoise(this.frame);
    const limit = dbToGain(this.opts.attenuationDb);

    // Level of the cleaned frame (what the gate judges).
    let sum = 0;
    for (let i = 0; i < n; i++) sum += this.frame[i]! * this.frame[i]!;
    const rms = Math.sqrt(sum / n);
    this.track(rms, vad);
    const target = this.opts.gate ? this.gateTarget(rms, vad) : 1;

    const prev = this.gain;
    // Opening: 2.5 ms ramp; closing: over the whole frame.
    const ramp = target > prev ? 120 : n;
    // The original, delayed like the denoiser output.
    const dryStart = (this.dryPos - n - this.denoiserDelay + 2 * dryCap) % dryCap;
    const cap = this.out.length;
    let w = (this.outRead + this.outLen) % cap;
    for (let i = 0; i < n; i++) {
      const g = i < ramp ? prev + ((target - prev) * (i + 1)) / ramp : target;
      const d = this.dry[(dryStart + i) % dryCap]!;
      const clean = this.frame[i]!;
      this.out[w] = g * (clean + limit * (d - clean));
      w = (w + 1) % cap;
    }
    this.outLen += n;
    this.gain = target;
  }

  private track(rms: number, vad: number): void {
    if (vad < 0.85 || rms <= 0) return;
    const step = Math.log(rms / this.voiceLevel);
    this.voiceLevel *= Math.exp(step * (step > 0 ? VOICE_LEVEL_UP : this.tuning.voiceLevelFall));
    this.voiceLevel = Math.min(VOICE_LEVEL_MAX, Math.max(VOICE_LEVEL_MIN, this.voiceLevel));
  }

  /** Gain the gate wants for this frame (1 = open). */
  private gateTarget(rms: number, vad: number): number {
    const t = this.tuning;
    // Opening needs speech near the user's level; once open, any speech keeps it open (so
    // quieter syllables and word endings are never chopped).
    const voiced = this.open
      ? vad >= t.vadKeep && rms >= this.voiceLevel * dbToGain(t.keepBelowVoiceDb)
      : vad >= t.vadOpen && rms >= this.voiceLevel * dbToGain(t.belowVoiceDb);
    const loud = vad >= t.loudVad && rms >= this.voiceLevel * dbToGain(t.loudDb);
    if (voiced || loud) {
      this.open = true;
      this.hold = t.holdFrames;
    } else if (this.hold > 0) {
      this.hold--;
    } else {
      this.open = false;
    }
    if (this.open) return 1;
    // Closed: depthDb further down, reached gradually (no hard edge).
    return Math.max(this.gain * t.releasePerFrame, dbToGain(t.depthDb));
  }
}
