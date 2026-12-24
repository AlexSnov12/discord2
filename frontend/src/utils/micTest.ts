import { createRnnoise } from './rnnoiseWasm.js';
import { VoiceCleaner, type VoiceCleanerOptions } from './voiceCleaner.js';

/**
 * «Escúchate» (B2): records a few seconds of the microphone and plays them back without cleaning
 * and cleaned exactly like the call does (RNNoise + attenuation limit + voice gate, same options),
 * so everyone can hear how the others hear them. Browser and Android only: the native engine
 * cleans inside Rust and would need its own recording command.
 *
 * Nothing runs until the user presses «Grabar»; the capture is released as soon as it ends.
 */

export const MIC_TEST_SECONDS = 5;
export const MIC_TEST_RATE = 48000;

/** Good speaking zone on the level bar, as peaks in dBFS: under it you sound faint, over it you clip. */
export const GOOD_ZONE_DB = { min: -30, max: -6 } as const;

/** 0-1 position on a −60…0 dBFS bar for a peak level (0-1). */
export function meterPosition(peak: number): number {
  if (!(peak > 0)) return 0;
  return Math.max(0, Math.min(1, (20 * Math.log10(peak) + 60) / 60));
}

/** Runs the call's cleaner over a recording (48 kHz mono) and returns the cleaned copy, aligned. */
export async function cleanRecording(
  samples: Float32Array,
  wasm: BufferSource,
  options: VoiceCleanerOptions,
): Promise<Float32Array<ArrayBuffer>> {
  const rn = await createRnnoise(wasm);
  try {
    const cleaner = new VoiceCleaner(rn.process, options);
    const quantum = 128;
    const padded = new Float32Array(Math.ceil((samples.length + 2048) / quantum) * quantum);
    padded.set(samples);
    const out = new Float32Array(padded.length);
    for (let i = 0; i < padded.length; i += quantum) {
      cleaner.process(padded.subarray(i, i + quantum), out.subarray(i, i + quantum));
    }
    // Framing latency plus RNNoise's own one frame: drop it so both versions start together.
    const delay = cleaner.latency + 480;
    return out.slice(delay, delay + samples.length);
  } finally {
    rn.destroy();
  }
}

/** Multiplies in place by the input gain («Ganancia de entrada»), soft-clipped like the call. */
export function applyGain(samples: Float32Array, gain: number): Float32Array {
  if (Math.abs(gain - 1) < 1e-4) return samples;
  for (let i = 0; i < samples.length; i++) samples[i] = Math.tanh(samples[i]! * gain);
  return samples;
}

export interface Recording {
  raw: Float32Array<ArrayBuffer>;
  /** Highest peak of the take (0-1). */
  peak: number;
}

/**
 * Records `seconds` of `stream` at 48 kHz. `onLevel(peak)` is called every ~80 ms for the level
 * bar. Resolves when done or rejects (aborted, no audio).
 */
export async function recordStream(
  stream: MediaStream,
  seconds: number,
  onLevel: (peak: number) => void,
  signal?: AbortSignal,
): Promise<Recording> {
  const ctx = new AudioContext({ sampleRate: MIC_TEST_RATE });
  try {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const meter = window.setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let p = 0;
      for (const v of buf) p = Math.max(p, Math.abs(v));
      onLevel(p);
    }, 80);

    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
    const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
    recorder.start();
    const stop = () => recorder.state !== 'inactive' && recorder.stop();
    const timer = window.setTimeout(stop, seconds * 1000);
    signal?.addEventListener('abort', stop);
    await stopped;
    window.clearTimeout(timer);
    window.clearInterval(meter);
    onLevel(0);
    if (signal?.aborted) throw new DOMException('Grabación cancelada', 'AbortError');

    const decoded = await ctx.decodeAudioData(await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer());
    const raw = new Float32Array(decoded.length);
    raw.set(decoded.getChannelData(0));
    let peak = 0;
    for (const v of raw) peak = Math.max(peak, Math.abs(v));
    return { raw, peak };
  } finally {
    void ctx.close().catch(() => undefined);
  }
}

/** Plays 48 kHz mono samples on `outputDeviceId` (when the browser can choose); resolves on end. */
export function playSamples(samples: Float32Array<ArrayBuffer>, outputDeviceId: string): { done: Promise<void>; stop: () => void } {
  const ctx = new AudioContext({ sampleRate: MIC_TEST_RATE });
  const sinkable = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
  if (outputDeviceId && typeof sinkable.setSinkId === 'function') void sinkable.setSinkId(outputDeviceId).catch(() => undefined);
  const buffer = ctx.createBuffer(1, samples.length, MIC_TEST_RATE);
  buffer.copyToChannel(samples, 0);
  const node = ctx.createBufferSource();
  node.buffer = buffer;
  node.connect(ctx.destination);
  const done = new Promise<void>((resolve) => (node.onended = () => resolve())).finally(() => void ctx.close().catch(() => undefined));
  node.start();
  return {
    done,
    stop: () => {
      try {
        node.stop();
      } catch {
        // already ended
      }
    },
  };
}
