import { useSyncExternalStore } from 'react';
import { clampSlider, VOICE_SLIDER_MAX } from './volumeCurve.js';

/**
 * What the user hears (per browser, `localStorage`): call master volume, per-person and
 * per-stream volumes, playlist volume and the optional voice leveling / playlist ducking.
 * Every volume is a slider position of `utils/volumeCurve.ts` (1 = 100 %), not a gain.
 * Changes apply at once (no save button), like the effects volume.
 */
export interface ListeningPrefs {
  /** General volume of the voices, 0..2 (each person also has their own). */
  voiceMaster: number;
  /** General volume of stream (screen share) audio, 0..2 (each stream also has its own). */
  streamMaster: number;
  /** Your own microphone input gain, 0..2 (what the others hear, not what you hear). */
  micGain: number;
  /** Evens out loud and quiet voices with a gentle per-voice compressor. */
  levelVoices: boolean;
  /** Lowers the playlist and stream (screen share) audio while someone else is talking. */
  duckMedia: boolean;
  /** Playlist player (YouTube or the server audio relay), 0..1. */
  playlistVolume: number;
  /** Per-person voice volume by LiveKit identity, 0..2 (missing = 100 %). */
  participants: Record<string, number>;
  /** Per-person stream (screen share) audio volume by identity, 0..2 (missing = default). */
  streams: Record<string, number>;
}

export const LISTENING_PREFS_KEY = 'discord2.listening';
const PREFS_VERSION = 1;
/** Remembered people per map; the oldest entries go first. */
const MAX_REMEMBERED = 200;
/**
 * Default volume of stream (screen share) audio: 85 % on the curve (−6 dB). Shared music and
 * games are mastered much louder than speech; at 100 % they mask the voices.
 */
export const DEFAULT_STREAM_VOLUME = 0.85;

export const DEFAULT_LISTENING_PREFS: ListeningPrefs = {
  voiceMaster: 1,
  streamMaster: 1,
  micGain: 1,
  levelVoices: false,
  duckMedia: false,
  playlistVolume: 0.85,
  participants: {},
  streams: {},
};

function normalizeMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    ([k, v]) => k.length > 0 && k.length <= 200 && typeof v === 'number' && Number.isFinite(v),
  );
  for (const [k, v] of entries.slice(-MAX_REMEMBERED)) {
    out[k] = clampSlider(v, VOICE_SLIDER_MAX);
  }
  return out;
}

export function normalizeListeningPrefs(raw: unknown): ListeningPrefs {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    voiceMaster: clampSlider(obj.voiceMaster, VOICE_SLIDER_MAX, DEFAULT_LISTENING_PREFS.voiceMaster),
    streamMaster: clampSlider(obj.streamMaster, VOICE_SLIDER_MAX, DEFAULT_LISTENING_PREFS.streamMaster),
    micGain: clampSlider(obj.micGain, VOICE_SLIDER_MAX, DEFAULT_LISTENING_PREFS.micGain),
    levelVoices: obj.levelVoices === true,
    duckMedia: obj.duckMedia === true,
    playlistVolume: clampSlider(obj.playlistVolume, 1, DEFAULT_LISTENING_PREFS.playlistVolume),
    participants: normalizeMap(obj.participants),
    streams: normalizeMap(obj.streams),
  };
}

export function loadListeningPrefs(): ListeningPrefs {
  try {
    return normalizeListeningPrefs(JSON.parse(localStorage.getItem(LISTENING_PREFS_KEY) ?? 'null'));
  } catch {
    return normalizeListeningPrefs(null);
  }
}

let prefs: ListeningPrefs | null = null;
const listeners = new Set<() => void>();

export function getListeningPrefs(): ListeningPrefs {
  return (prefs ??= loadListeningPrefs());
}

export function setListeningPrefs(next: ListeningPrefs): void {
  prefs = normalizeListeningPrefs(next);
  try {
    localStorage.setItem(LISTENING_PREFS_KEY, JSON.stringify({ v: PREFS_VERSION, ...prefs }));
  } catch {
    /* storage unavailable */
  }
  for (const l of listeners) l();
}

export function updateListeningPrefs(patch: Partial<ListeningPrefs>): void {
  setListeningPrefs({ ...getListeningPrefs(), ...patch });
}

function withEntry(
  map: Record<string, number>,
  key: string,
  pos: number,
  defaultPos: number,
): Record<string, number> {
  const next = { ...map };
  delete next[key]; // re-insert last so it counts as the most recent
  const value = clampSlider(pos, VOICE_SLIDER_MAX);
  if (value !== defaultPos) next[key] = value;
  return next;
}

export function setParticipantVolumePref(identity: string, pos: number): void {
  const current = getListeningPrefs();
  setListeningPrefs({ ...current, participants: withEntry(current.participants, identity, pos, 1) });
}

export function setStreamVolumePref(identity: string, pos: number): void {
  const current = getListeningPrefs();
  setListeningPrefs({ ...current, streams: withEntry(current.streams, identity, pos, DEFAULT_STREAM_VOLUME) });
}

export function subscribeListeningPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useListeningPrefs(): ListeningPrefs {
  return useSyncExternalStore(subscribeListeningPrefs, getListeningPrefs, getListeningPrefs);
}

/** Test helper: forget the cached copy so the next read hits `localStorage` again. */
export function resetListeningPrefsCache(): void {
  prefs = null;
}
