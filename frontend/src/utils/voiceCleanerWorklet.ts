/**
 * AudioWorklet of the browser microphone: RNNoise + attenuation limit + voice gate
 * ([`VoiceCleaner`]). Loaded by `micProcessor.ts` with `audioWorklet.addModule()`; Vite
 * bundles it as its own file (`?worker&url`). Options change live through the port:
 * `{ attenuationDb, gate }`.
 */
import { createRnnoise, type RnnoiseInstance } from './rnnoiseWasm.js';
import { VOICE_CLEANER_WORKLET, VoiceCleaner, type VoiceCleanerOptions } from './voiceCleaner.js';

// AudioWorkletGlobalScope (not in the DOM lib).
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}

interface CleanerProcessorOptions {
  processorOptions: { wasmBinary: ArrayBuffer; options: VoiceCleanerOptions };
}

class VoiceCleanerProcessor extends AudioWorkletProcessor {
  private cleaner: VoiceCleaner | null = null;
  private rnnoise: RnnoiseInstance | null = null;
  private options: VoiceCleanerOptions;
  private destroyed = false;

  constructor(init: CleanerProcessorOptions) {
    super();
    this.options = init.processorOptions.options;
    this.port.onmessage = (e: MessageEvent) => {
      if (e.data === 'destroy') {
        this.destroy();
      } else if (e.data && typeof e.data === 'object') {
        this.options = { ...this.options, ...(e.data as Partial<VoiceCleanerOptions>) };
        this.cleaner?.setOptions(this.options);
      }
    };
    if (sampleRate !== 48000) {
      // RNNoise is a 48 kHz model; at 44.1 kHz it still works, slightly less well.
      this.port.postMessage({ warning: `sampleRate ${sampleRate}` });
    }
    void createRnnoise(init.processorOptions.wasmBinary).then(
      (rn) => {
        if (this.destroyed) {
          rn.destroy();
          return;
        }
        this.rnnoise = rn;
        this.cleaner = new VoiceCleaner(rn.process, this.options);
        this.port.postMessage({ ready: true, latency: this.cleaner.latency });
      },
      (err: unknown) => this.port.postMessage({ error: String(err) }),
    );
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.destroyed) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;
    if (!input) {
      output.fill(0);
      return true;
    }
    if (this.cleaner) this.cleaner.process(input, output);
    else output.set(input); // until RNNoise is loaded (a few ms)
    return true;
  }

  private destroy(): void {
    this.destroyed = true;
    this.rnnoise?.destroy();
    this.rnnoise = null;
    this.cleaner = null;
  }
}

registerProcessor(VOICE_CLEANER_WORKLET, VoiceCleanerProcessor);
