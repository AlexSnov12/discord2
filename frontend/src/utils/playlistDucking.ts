import { useEffect, useState, useSyncExternalStore } from 'react';

/**
 * Optional media ducking: while someone else in the call is talking the playlist and the
 * stream (screen share) audio play
 * {@link DUCK_DB} quieter, and it comes back {@link DUCK_RELEASE_MS} after the last word so
 * short pauses between words don't make the music pump.
 *
 * `VoiceStage` reports whether a remote person is speaking; `PlaylistPanel` and the stream
 * audio of `VoiceStage` read the factor.
 */
export const DUCK_DB = -12;
export const DUCK_GAIN = 10 ** (DUCK_DB / 20);
export const DUCK_RELEASE_MS = 1200;

let remoteSpeaking = false;
const listeners = new Set<() => void>();

export function setRemoteSpeaking(next: boolean): void {
  if (next === remoteSpeaking) return;
  remoteSpeaking = next;
  for (const l of listeners) l();
}

export function getRemoteSpeaking(): boolean {
  return remoteSpeaking;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Gain multiplier for the playlist / stream audio: {@link DUCK_GAIN} while ducked, 1 otherwise. */
export function useDuckFactor(enabled: boolean): number {
  const speaking = useSyncExternalStore(subscribe, getRemoteSpeaking, getRemoteSpeaking);
  const [ducked, setDucked] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setDucked(false);
      return;
    }
    if (speaking) {
      setDucked(true);
      return;
    }
    const t = setTimeout(() => setDucked(false), DUCK_RELEASE_MS);
    return () => clearTimeout(t);
  }, [enabled, speaking]);

  return enabled && ducked ? DUCK_GAIN : 1;
}
