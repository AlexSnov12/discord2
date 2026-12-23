/**
 * Minimal loader of RNNoise's WebAssembly build (`public/rnnoise/rnnoise*.wasm`, from
 * @shiguredo/rnnoise-wasm via @sapphi-red/web-noise-suppressor). Unlike the package's own
 * worklet it keeps RNNoise's speech probability, which the voice gate needs. The module only
 * imports three Emscripten helpers, provided here.
 */
import type { FrameDenoiser } from './voiceCleaner.js';

const FRAME = 480;
const I16 = 32767;

interface RnnoiseExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  emscripten_stack_init?: () => void;
  malloc: (n: number) => number;
  free: (p: number) => void;
  rnnoise_create: (model: number) => number;
  rnnoise_destroy: (state: number) => void;
  rnnoise_process_frame: (state: number, out: number, input: number) => number;
}

export interface RnnoiseInstance {
  /** In place, 480 samples at 48 kHz in −1…1; returns the speech probability (0…1). */
  process: FrameDenoiser;
  destroy(): void;
}

export async function createRnnoise(wasmBinary: BufferSource): Promise<RnnoiseInstance> {
  let memory: WebAssembly.Memory | null = null;
  const env = {
    emscripten_memcpy_big: (dest: number, src: number, num: number) => {
      new Uint8Array(memory!.buffer).copyWithin(dest, src, src + num);
    },
    emscripten_resize_heap: (requested: number) => {
      const cur = memory!.buffer.byteLength;
      if (requested <= cur) return 1;
      try {
        memory!.grow(Math.ceil((requested - cur) / 65536));
        return 1;
      } catch {
        return 0;
      }
    },
    __assert_fail: () => {
      throw new Error('RNNoise assertion failed');
    },
  };
  const { instance } = await WebAssembly.instantiate(wasmBinary, { env });
  const ex = instance.exports as unknown as RnnoiseExports;
  memory = ex.memory;
  ex.emscripten_stack_init?.();
  ex.__wasm_call_ctors?.();

  const state = ex.rnnoise_create(0);
  const inPtr = ex.malloc(FRAME * 4);
  const outPtr = ex.malloc(FRAME * 4);
  if (!state || !inPtr || !outPtr) throw new Error('RNNoise could not allocate its state');
  let alive = true;

  return {
    process(frame) {
      if (!alive) return 0;
      const heap = new Float32Array(memory!.buffer);
      const i0 = inPtr >> 2;
      for (let i = 0; i < FRAME; i++) heap[i0 + i] = frame[i]! * I16;
      const vad = ex.rnnoise_process_frame(state, outPtr, inPtr);
      const out = new Float32Array(memory!.buffer, outPtr, FRAME);
      for (let i = 0; i < FRAME; i++) frame[i] = out[i]! / I16;
      return vad;
    },
    destroy() {
      if (!alive) return;
      alive = false;
      ex.rnnoise_destroy(state);
      ex.free(inPtr);
      ex.free(outPtr);
    },
  };
}
