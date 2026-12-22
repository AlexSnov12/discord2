import { api, stickerSoundUrl } from '../api/client.js';
import { gainToSlider, sliderToGain } from './volumeCurve.js';

/** Fixed base level of sticker sounds, well below voices (which play at 1.0). */
export const STICKER_SOUND_BASE_GAIN = 0.35;
const PREFS_KEY = 'discord2.stickerSound';
/** Marks prefs whose volume is already a curve position (older ones stored a linear gain). */
const VOLUME_SCALE = 'perceptual';
const MAX_CACHED_BUFFERS = 30;
const MAX_CACHED_AUDIO_BYTES = 16 * 1024 * 1024;

export interface StickerSoundPrefs {
  muted: boolean;
  /** 0..1 slider position (perceptual curve, `utils/volumeCurve.ts`) on top of the base gain. */
  volume: number;
}

export const DEFAULT_STICKER_SOUND_PREFS: StickerSoundPrefs = { muted: false, volume: 1 };

export function loadStickerSoundPrefs(): StickerSoundPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? 'null') as
      | (Partial<StickerSoundPrefs> & { volumeScale?: unknown })
      | null;
    let volume = typeof raw?.volume === 'number' && Number.isFinite(raw.volume) ? Math.min(1, Math.max(0, raw.volume)) : 1;
    // Migration: the volume used to be the linear gain; keep the same loudness.
    if (raw && raw.volumeScale !== VOLUME_SCALE) volume = gainToSlider(volume);
    return { muted: raw?.muted === true, volume };
  } catch {
    return { ...DEFAULT_STICKER_SOUND_PREFS };
  }
}

export function saveStickerSoundPrefs(prefs: StickerSoundPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs, volumeScale: VOLUME_SCALE }));
  } catch {
    /* storage unavailable */
  }
}

let prefs: StickerSoundPrefs | null = null;
const prefListeners = new Set<() => void>();

export function getStickerSoundPrefs(): StickerSoundPrefs {
  return (prefs ??= loadStickerSoundPrefs());
}

export function setStickerSoundPrefs(next: StickerSoundPrefs): void {
  prefs = { muted: next.muted, volume: Math.min(1, Math.max(0, next.volume)) };
  saveStickerSoundPrefs(prefs);
  for (const l of prefListeners) l();
}

export function subscribeStickerSoundPrefs(listener: () => void): () => void {
  prefListeners.add(listener);
  return () => prefListeners.delete(listener);
}

type AudioCtor = typeof AudioContext;
let ctx: AudioContext | null = null;
const buffers = new Map<string, { buffer: AudioBuffer; bytes: number }>();
const pendingBuffers = new Map<string, Promise<AudioBuffer | null>>();
let cachedAudioBytes = 0;
interface Playing {
  source: AudioBufferSourceNode;
  gain: GainNode;
  /** Cuts the sound short (the oldest one, past the cap) and reports it as ended. */
  cut: () => void;
}
/**
 * Most sticker sounds playing at once. Every sound is independent (two stickers in a row, or the
 * same one twice, overlap); past the cap the OLDEST is cut so the newest (the one just sent or
 * pressed) is always heard and spam never stacks up more than this.
 */
export const MAX_SIMULTANEOUS_STICKER_SOUNDS = 6;
/** Sounds playing now, oldest first. */
const playing = new Set<Playing>();
/** stickerId → whether it has a sound (asked once per sticker; edits invalidate it). */
const soundInfo = new Map<string, Promise<boolean>>();
const MAX_SOUND_INFO = 500;
let gestureUnlockArmed = false;

/** Editing/removing a sound invalidates its cache without interrupting a reaction already playing. */
export function invalidateStickerSound(stickerId: string): void {
  const cached = buffers.get(stickerId);
  if (cached) {
    cachedAudioBytes -= cached.bytes;
    buffers.delete(stickerId);
  }
  pendingBuffers.delete(stickerId);
  soundInfo.delete(stickerId);
}

/**
 * Whether a sticker has a sound, without downloading it (`GET /api/stickers/:id`). Answers are
 * kept for the session; a failed request is not, so a later render asks again.
 */
export function stickerHasSound(stickerId: string): Promise<boolean> {
  let known = soundInfo.get(stickerId);
  if (!known) {
    known = api
      .getStickerInfo(stickerId)
      .then((info) => info?.hasSound === true)
      .catch(() => {
        soundInfo.delete(stickerId);
        return false;
      });
    soundInfo.set(stickerId, known);
    if (soundInfo.size > MAX_SOUND_INFO) soundInfo.delete(soundInfo.keys().next().value as string);
  }
  return known;
}

/**
 * A context created before the page got any user gesture starts suspended, and `resume()` called
 * from a WebSocket event (a sticker arriving) is refused until one happens. Resume it on the
 * first click or key press so later stickers are heard.
 */
function resumeOnFirstGesture(context: AudioContext): void {
  if (gestureUnlockArmed || typeof window === 'undefined') return;
  gestureUnlockArmed = true;
  const unlock = () => {
    void context.resume().catch(() => undefined);
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
    gestureUnlockArmed = false;
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
}

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor: AudioCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  ctx ??= new Ctor();
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => undefined);
    resumeOnFirstGesture(ctx);
  }
  return ctx;
}

function loadBuffer(context: AudioContext, stickerId: string): Promise<AudioBuffer | null> {
  const cached = buffers.get(stickerId);
  if (cached) {
    // Refresh recency so frequently used reactions are kept in the byte budget.
    buffers.delete(stickerId);
    buffers.set(stickerId, cached);
    return Promise.resolve(cached.buffer);
  }
  const pending = pendingBuffers.get(stickerId);
  if (pending) return pending;

  const request = fetch(stickerSoundUrl(stickerId), { credentials: 'include' })
    .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(String(res.status)))))
    .then((data) => context.decodeAudioData(data))
    .then((buffer) => {
      const bytes = buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
      // A large sound can still play; only decoded buffers retained for later use
      // count toward the cache. Eviction never touches active source nodes.
      if (pendingBuffers.get(stickerId) === request && bytes <= MAX_CACHED_AUDIO_BYTES) {
        buffers.set(stickerId, { buffer, bytes });
        cachedAudioBytes += bytes;
        for (const [id, entry] of buffers) {
          if (cachedAudioBytes <= MAX_CACHED_AUDIO_BYTES && buffers.size <= MAX_CACHED_BUFFERS) break;
          buffers.delete(id);
          cachedAudioBytes -= entry.bytes;
        }
      }
      return buffer;
    })
    .catch(() => null)
    .finally(() => {
      if (pendingBuffers.get(stickerId) === request) pendingBuffers.delete(stickerId);
    });
  pendingBuffers.set(stickerId, request);
  return request;
}

export interface PlayStickerSoundOptions {
  /** Plays the sound this many times in a row (default once). */
  times?: number;
  /** Called once when the last repetition ends or the sound is cut by a newer one. */
  onEnded?: () => void;
}

const soundsAllowed = (p: StickerSoundPrefs) => !p.muted && p.volume > 0;

/**
 * Plays a sticker's sound in the background through Web Audio, at a fixed low level
 * (base gain × the user's own volume). Sounds overlap (up to MAX_SIMULTANEOUS_STICKER_SOUNDS;
 * then the oldest is cut), and nothing plays while the user has them muted. Resolves with
 * whether it started; `onEnded` is only called for a sound that started. Never throws.
 */
export async function playStickerSound(stickerId: string, options: PlayStickerSoundOptions = {}): Promise<boolean> {
  if (!soundsAllowed(getStickerSoundPrefs())) return false;
  const context = getContext();
  if (!context) return false;
  const buffer = await loadBuffer(context, stickerId);
  // Preferences may have changed while the sound was loading.
  const latest = getStickerSoundPrefs();
  if (!buffer || !soundsAllowed(latest)) return false;

  while (playing.size >= MAX_SIMULTANEOUS_STICKER_SOUNDS) playing.values().next().value!.cut();
  const gain = context.createGain();
  gain.gain.value = STICKER_SOUND_BASE_GAIN * sliderToGain(latest.volume);
  gain.connect(context.destination);
  let left = Math.max(1, Math.floor(options.times ?? 1));
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    playing.delete(entry);
    options.onEnded?.();
  };
  const startOne = (): AudioBufferSourceNode => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    source.onended = () => {
      source.disconnect();
      // Muting midway stops the repetitions; the current one is never cut.
      if (!done && --left > 0 && soundsAllowed(getStickerSoundPrefs())) {
        entry.source = startOne();
        return;
      }
      gain.disconnect();
      finish();
    };
    source.start();
    return source;
  };
  const entry: Playing = {
    source: null as unknown as AudioBufferSourceNode,
    gain,
    cut: () => {
      try {
        entry.source.stop();
      } catch {
        /* already ended */
      }
      finish();
    },
  };
  playing.add(entry);
  entry.source = startOne();
  return true;
}

/** Sticker sounds playing right now. */
export function playingStickerSoundCount(): number {
  return playing.size;
}

/** Test helper: forget the shared context, cached buffers and preferences. */
export function resetStickerSoundForTests(): void {
  ctx = null;
  prefs = null;
  buffers.clear();
  pendingBuffers.clear();
  cachedAudioBytes = 0;
  playing.clear();
  soundInfo.clear();
}
