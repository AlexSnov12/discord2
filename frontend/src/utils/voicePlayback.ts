/**
 * Web Audio playback of the remote call audio in the browser (the desktop app with the native
 * engine plays it in Rust instead).
 *
 * `HTMLMediaElement.volume` stops at 1.0, so voices that arrive quiet can't be raised. A remote
 * track that needs more than 100 % in total (person × general) or voice leveling goes through
 * its own chain and a shared master bus (the rest keep playing on their plain `<audio>`, so the
 * usual case behaves exactly as before, browser echo cancellation included):
 *
 *   track → [leveler: soft compressor, optional] → GainNode (person) ─┐
 *   track → …                                                         ├→ GainNode (master)
 *                                                                     │   → limiter (compressor)
 *                                                                     │   → soft clipper → output
 *
 * The limiter + soft clipper keep the boost zone (up to 300 %) and the sum of several loud
 * voices from clipping. The `<audio>` element stays attached but muted: Chrome only pulls
 * remote WebRTC audio into Web Audio while a media element consumes the stream.
 *
 * Output device: `AudioContext.setSinkId` where available (Chromium); otherwise (Firefox) the
 * mix is sent to a hidden `<audio>` element that supports `setSinkId`.
 */

type SinkAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };
type SinkMediaElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

/** Limiter threshold (dBFS). */
const LIMITER_THRESHOLD_DB = -2;
/** Soft clipper: untouched below the knee, approaches the ceiling above it (same as native). */
const CLIP_KNEE = 0.8;
const CLIP_CEILING = 0.97;
/** Gain changes are smoothed over this time constant (no zipper noise). */
const GAIN_SMOOTHING_S = 0.04;

export interface VoiceChannel {
  setGain(gain: number): void;
  setLeveling(enabled: boolean): void;
  dispose(): void;
}

/** Soft clipper curve shared with the tests. */
export function softClipCurve(samples = 2049): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const range = CLIP_CEILING - CLIP_KNEE;
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= CLIP_KNEE ? a : CLIP_KNEE + range * Math.tanh((a - CLIP_KNEE) / range);
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

function setParam(ctx: BaseAudioContext, param: AudioParam, value: number): void {
  const v = Number.isFinite(value) ? Math.max(0, value) : 0;
  try {
    param.setTargetAtTime(v, ctx.currentTime, GAIN_SMOOTHING_S);
  } catch {
    param.value = v;
  }
}

class VoicePlaybackEngine {
  private ctx: SinkAudioContext | null = null;
  private master: GainNode | null = null;
  private sinkEl: SinkMediaElement | null = null;
  private failed = false;
  private masterGain = 1;
  private outputDeviceId = '';
  private resumeListening = false;

  /** True when Web Audio is usable here (otherwise callers fall back to `<audio>.volume`). */
  isSupported(): boolean {
    return this.ensure() !== null;
  }

  private ensure(): SinkAudioContext | null {
    if (this.ctx) return this.ctx;
    if (this.failed) return null;
    const Ctor =
      typeof window !== 'undefined'
        ? (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    if (!Ctor) {
      this.failed = true;
      return null;
    }
    try {
      const ctx: SinkAudioContext = new Ctor({ latencyHint: 'interactive' });
      const master = ctx.createGain();
      master.gain.value = this.masterGain;

      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = LIMITER_THRESHOLD_DB;
      limiter.knee.value = 2;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.2;

      const clipper = ctx.createWaveShaper();
      clipper.curve = softClipCurve();
      clipper.oversample = '2x';

      master.connect(limiter);
      limiter.connect(clipper);

      if (typeof ctx.setSinkId !== 'function' && typeof HTMLMediaElement !== 'undefined' &&
          'setSinkId' in HTMLMediaElement.prototype && typeof ctx.createMediaStreamDestination === 'function') {
        const dest = ctx.createMediaStreamDestination();
        clipper.connect(dest);
        const el = document.createElement('audio') as SinkMediaElement;
        el.autoplay = true;
        el.srcObject = dest.stream;
        this.sinkEl = el;
      } else {
        clipper.connect(ctx.destination);
      }

      this.ctx = ctx;
      this.master = master;
      if (this.outputDeviceId) this.applyOutputDevice();
      return ctx;
    } catch {
      this.failed = true;
      return null;
    }
  }

  /** Resumes the context; browsers keep it suspended until a user gesture. */
  resume(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
      if (!this.resumeListening && typeof window !== 'undefined') {
        this.resumeListening = true;
        const retry = () => {
          void ctx.resume().catch(() => undefined);
          void this.sinkEl?.play().catch(() => undefined);
          if (ctx.state === 'running') {
            window.removeEventListener('pointerdown', retry, true);
            window.removeEventListener('keydown', retry, true);
            this.resumeListening = false;
          }
        };
        window.addEventListener('pointerdown', retry, true);
        window.addEventListener('keydown', retry, true);
      }
    }
    void this.sinkEl?.play().catch(() => undefined);
  }

  setMasterGain(gain: number): void {
    this.masterGain = Number.isFinite(gain) ? Math.max(0, gain) : 1;
    if (this.ctx && this.master) setParam(this.ctx, this.master.gain, this.masterGain);
  }

  setOutputDevice(deviceId: string): void {
    if (deviceId === this.outputDeviceId) return;
    this.outputDeviceId = deviceId;
    this.applyOutputDevice();
  }

  private applyOutputDevice(): void {
    const id = this.outputDeviceId;
    if (this.sinkEl?.setSinkId) {
      void this.sinkEl.setSinkId(id).catch(() => undefined);
    } else if (this.ctx?.setSinkId) {
      void this.ctx.setSinkId(id).catch(() => undefined);
    }
  }

  /** Routes a remote track through its own gain into the master bus. */
  attach(track: MediaStreamTrack, options: { gain: number; leveling: boolean }): VoiceChannel | null {
    const ctx = this.ensure();
    const master = this.master;
    if (!ctx || !master) return null;
    let source: MediaStreamAudioSourceNode;
    try {
      source = ctx.createMediaStreamSource(new MediaStream([track]));
    } catch {
      return null;
    }
    const gainNode = ctx.createGain();
    gainNode.gain.value = Number.isFinite(options.gain) ? Math.max(0, options.gain) : 1;
    gainNode.connect(master);

    let leveler: DynamicsCompressorNode | null = null;
    const wire = (leveling: boolean) => {
      try {
        source.disconnect();
        leveler?.disconnect();
      } catch {
        /* not connected yet */
      }
      if (leveling) {
        // Gentle compression; the node's automatic make-up gain lifts the quiet voices
        // (≈ +11 dB) while loud ones get pulled toward them.
        leveler ??= ctx.createDynamicsCompressor();
        leveler.threshold.value = -28;
        leveler.knee.value = 12;
        leveler.ratio.value = 3;
        leveler.attack.value = 0.01;
        leveler.release.value = 0.35;
        source.connect(leveler);
        leveler.connect(gainNode);
      } else {
        source.connect(gainNode);
      }
    };
    let leveling = options.leveling;
    wire(leveling);
    this.resume();

    return {
      setGain: (gain) => setParam(ctx, gainNode.gain, gain),
      setLeveling: (next) => {
        if (next === leveling) return;
        leveling = next;
        wire(leveling);
      },
      dispose: () => {
        try {
          source.disconnect();
          leveler?.disconnect();
          gainNode.disconnect();
        } catch {
          /* already gone */
        }
      },
    };
  }
}

export const voicePlayback = new VoicePlaybackEngine();
