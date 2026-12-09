import { stickerSoundUrl } from '../api/client.js';
import { gainToSlider, sliderToGain } from './volumeCurve.js';

/** Fixed base level of sticker sounds, well below voices (which play at 1.0). */
export const STICKER_SOUND_BASE_GAIN = 0.35;
const PREFS_KEY = 'discord2.stickerSound';
/** Marks prefs whose volume is already a curve position (older ones stored a linear gain). */
const VOLUME_SCALE = 'perceptual';
const MAX_CACHED_BUFFERS = 30;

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
const buffers = new Map<string, Promise<AudioBuffer | null>>();
const playing = new Map<number, { source: AudioBufferSourceNode; gain: GainNode }>();

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor: AudioCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  ctx ??= new Ctor();
  if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  return ctx;
}

function loadBuffer(context: AudioContext, stickerId: string): Promise<AudioBuffer | null> {
  let pending = buffers.get(stickerId);
  if (!pending) {
    pending = fetch(stickerSoundUrl(stickerId), { credentials: 'include' })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(String(res.status)))))
      .then((data) => context.decodeAudioData(data))
      .catch(() => {
        buffers.delete(stickerId); // allow a retry on the next reaction
        return null;
      });
    buffers.set(stickerId, pending);
    if (buffers.size > MAX_CACHED_BUFFERS) buffers.delete(buffers.keys().next().value as string);
  }
  return pending;
}

/**
 * Plays a sticker's sound in the background through Web Audio, at a fixed low level
 * (base gain × the user's own volume). One sound per sender at a time (a new one cuts the
 * previous), and nothing plays while the user has them muted. Never throws.
 */
export async function playStickerSound(stickerId: string, senderId: number): Promise<boolean> {
  const current = getStickerSoundPrefs();
  if (current.muted || current.volume <= 0) return false;
  const context = getContext();
  if (!context) return false;
  const buffer = await loadBuffer(context, stickerId);
  // Preferences may have changed while the sound was loading.
  const latest = getStickerSoundPrefs();
  if (!buffer || latest.muted || latest.volume <= 0) return false;

  try {
    playing.get(senderId)?.source.stop();
  } catch {
    /* already ended */
  }
  const source = context.createBufferSource();
  const gain = context.createGain();
  gain.gain.value = STICKER_SOUND_BASE_GAIN * sliderToGain(latest.volume);
  source.buffer = buffer;
  source.connect(gain);
  gain.connect(context.destination);
  const entry = { source, gain };
  playing.set(senderId, entry);
  source.onended = () => {
    if (playing.get(senderId) === entry) playing.delete(senderId);
    source.disconnect();
    gain.disconnect();
  };
  source.start();
  return true;
}

/** Test helper: forget the shared context, cached buffers and preferences. */
export function resetStickerSoundForTests(): void {
  ctx = null;
  prefs = null;
  buffers.clear();
  playing.clear();
}
