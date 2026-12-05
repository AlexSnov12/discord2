import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';

let cachedWasmPromise: Promise<ArrayBuffer> | null = null;

/**
 * LiveKit TrackProcessor using RNNoise WebAssembly via AudioWorklet.
 * Filters background noise (fans, keyboards, ambient hum) locally in the browser.
 */
export function createRnnoiseTrackProcessor(): TrackProcessor<
  Track.Kind.Audio,
  AudioProcessorOptions
> {
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let workletNode: (AudioNode & { destroy?: () => void }) | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;

  const processor: TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> = {
    name: 'rnnoise',
    processedTrack: undefined,

    async init(opts: AudioProcessorOptions) {
      await processor.destroy();
      const { loadRnnoise, RnnoiseWorkletNode } = await import('@sapphi-red/web-noise-suppressor');
      if (!cachedWasmPromise) {
        cachedWasmPromise = loadRnnoise({
          url: '/rnnoise/rnnoise.wasm',
          simdUrl: '/rnnoise/rnnoise_simd.wasm',
        });
      }
      const wasmBinary = await cachedWasmPromise;
      const audioCtx = opts.audioContext ?? new AudioContext({ sampleRate: 48000 });
      ctx = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      await audioCtx.audioWorklet.addModule('/rnnoise/workletProcessor.js');

      const srcStream = new MediaStream([opts.track]);
      source = audioCtx.createMediaStreamSource(srcStream);
      workletNode = new RnnoiseWorkletNode(audioCtx, {
        maxChannels: 1,
        wasmBinary,
      });
      destination = audioCtx.createMediaStreamDestination();
      source.connect(workletNode);
      workletNode.connect(destination);
      processor.processedTrack = destination.stream.getAudioTracks()[0];
    },

    async restart(opts: AudioProcessorOptions) {
      await processor.init(opts);
    },

    async destroy() {
      try {
        source?.disconnect();
      } catch {
        // ignore
      }
      try {
        workletNode?.disconnect();
        workletNode?.destroy?.();
      } catch {
        // ignore
      }
      source = null;
      workletNode = null;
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
