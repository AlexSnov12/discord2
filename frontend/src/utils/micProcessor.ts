import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';
import { getListeningPrefs, subscribeListeningPrefs } from './listeningPrefs.js';
import { NOISE_INTENSITY_DB, VOICE_CLEANER_WORKLET, type VoiceCleanerOptions } from './voiceCleaner.js';
import { sliderToGain } from './volumeCurve.js';
import workletUrl from './voiceCleanerWorklet.ts?worker&url';

let cachedWasmPromise: Promise<ArrayBuffer> | null = null;

export const MIC_PROCESSOR_NAMES = { rnnoise: 'mic-rnnoise', gain: 'mic-gain' } as const;

/** RNNoise's WebAssembly, fetched once (SIMD build when the browser supports it). */
export async function loadRnnoiseWasm(): Promise<ArrayBuffer> {
  if (!cachedWasmPromise) {
    cachedWasmPromise = import('@sapphi-red/web-noise-suppressor').then(({ loadRnnoise }) =>
      loadRnnoise({ url: '/rnnoise/rnnoise.wasm', simdUrl: '/rnnoise/rnnoise_simd.wasm' }),
    );
    cachedWasmPromise.catch(() => {
      cachedWasmPromise = null;
    });
  }
  return cachedWasmPromise;
}

/** Current microphone input gain (linear) from the listening prefs. */
export function micInputGain(): number {
  return sliderToGain(getListeningPrefs().micGain);
}

/** Whether the microphone needs the processor at all (noise suppression or a gain ≠ 100 %). */
export function micNeedsProcessor(rnnoise: boolean, gain = micInputGain()): boolean {
  return rnnoise || Math.abs(gain - 1) > 1e-4;
}

/** A processor whose AI cleaner options can change without rebuilding it. */
export type MicProcessor = TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> & {
  setCleanerOptions(options: VoiceCleanerOptions): void;
};

/**
 * LiveKit TrackProcessor for the microphone (LiveKit allows one per track):
 *
 *   mic → [voice cleaner worklet: RNNoise + attenuation limit + voice gate, optional]
 *       → GainNode (input gain) → published track
 *
 * The cleaner (`voiceCleaner.ts`) filters background noise locally; its intensity and gate
 * change live with `setCleanerOptions`. The gain follows the "Ganancia de entrada" slider
 * live, without restarting the processor. Never applied to the shared screen audio.
 */
export function createMicProcessor(
  options: { rnnoise: boolean; cleaner?: VoiceCleanerOptions } = { rnnoise: true },
): MicProcessor {
  let cleanerOptions: VoiceCleanerOptions = options.cleaner ?? { attenuationDb: NOISE_INTENSITY_DB.media, gate: true };
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let gainNode: GainNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let unsubscribe: (() => void) | null = null;

  const processor: MicProcessor = {
    name: options.rnnoise ? MIC_PROCESSOR_NAMES.rnnoise : MIC_PROCESSOR_NAMES.gain,
    processedTrack: undefined,

    setCleanerOptions(next: VoiceCleanerOptions) {
      cleanerOptions = { ...next };
      workletNode?.port.postMessage(cleanerOptions);
    },

    async init(opts: AudioProcessorOptions) {
      await processor.destroy();
      const audioCtx = opts.audioContext ?? new AudioContext({ sampleRate: 48000 });
      ctx = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      source = audioCtx.createMediaStreamSource(new MediaStream([opts.track]));
      gainNode = audioCtx.createGain();
      gainNode.gain.value = micInputGain();
      destination = audioCtx.createMediaStreamDestination();

      if (options.rnnoise) {
        const wasmBinary = await loadRnnoiseWasm();
        await audioCtx.audioWorklet.addModule(workletUrl);
        workletNode = new AudioWorkletNode(audioCtx, VOICE_CLEANER_WORKLET, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
          outputChannelCount: [1],
          processorOptions: { wasmBinary, options: cleanerOptions },
        });
        source.connect(workletNode);
        workletNode.connect(gainNode);
      } else {
        source.connect(gainNode);
      }
      gainNode.connect(destination);

      const node = gainNode;
      unsubscribe = subscribeListeningPrefs(() => {
        try {
          node.gain.setTargetAtTime(micInputGain(), audioCtx.currentTime, 0.03);
        } catch {
          node.gain.value = micInputGain();
        }
      });
      processor.processedTrack = destination.stream.getAudioTracks()[0];
    },

    async restart(opts: AudioProcessorOptions) {
      await processor.init(opts);
    },

    async destroy() {
      unsubscribe?.();
      unsubscribe = null;
      for (const node of [source, workletNode, gainNode]) {
        try {
          node?.disconnect();
        } catch {
          // ignore
        }
      }
      try {
        workletNode?.port.postMessage('destroy');
      } catch {
        // ignore
      }
      source = null;
      workletNode = null;
      gainNode = null;
      destination = null;
      processor.processedTrack = undefined;
      if (ctx) {
        const toClose = ctx;
        ctx = null;
        await toClose.close().catch(() => undefined);
      }
    },
  };

  return processor;
}

// ---------------------------------------------------------------------------
// Level meter source
// ---------------------------------------------------------------------------

/** Returns the microphone peak level (0..1) since the previous read. */
export type MicLevelSource = () => number | Promise<number>;

let levelSource: MicLevelSource | null = null;
const sourceListeners = new Set<() => void>();

/** `VoiceStage` registers where the level comes from (browser track or native engine). */
export function setMicLevelSource(source: MicLevelSource | null): void {
  levelSource = source;
  for (const l of sourceListeners) l();
}

export function getMicLevelSource(): MicLevelSource | null {
  return levelSource;
}

export function subscribeMicLevelSource(listener: () => void): () => void {
  sourceListeners.add(listener);
  return () => sourceListeners.delete(listener);
}

/**
 * Level source for a browser `MediaStreamTrack` (the published, processed microphone).
 * `getTrack` is read on every call so a processor swap (new processed track) is followed.
 */
export function createTrackLevelSource(getTrack: () => MediaStreamTrack | undefined): {
  source: MicLevelSource;
  dispose: () => void;
} {
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let node: MediaStreamAudioSourceNode | null = null;
  let current: MediaStreamTrack | undefined;
  let buf: Float32Array<ArrayBuffer> | null = null;

  const teardown = () => {
    try {
      node?.disconnect();
    } catch {
      // ignore
    }
    node = null;
  };

  const source: MicLevelSource = () => {
    const track = getTrack();
    if (!track || track.readyState === 'ended') return 0;
    try {
      if (!ctx) {
        const Ctor = window.AudioContext;
        if (!Ctor) return 0;
        ctx = new Ctor();
        analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        buf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      }
      if (track !== current) {
        teardown();
        current = track;
        node = ctx.createMediaStreamSource(new MediaStream([track]));
        node.connect(analyser!);
      }
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      analyser!.getFloatTimeDomainData(buf!);
      let peak = 0;
      for (const v of buf!) peak = Math.max(peak, Math.abs(v));
      return Math.min(1, peak);
    } catch {
      return 0;
    }
  };

  return {
    source,
    dispose: () => {
      teardown();
      void ctx?.close().catch(() => undefined);
      ctx = null;
    },
  };
}
