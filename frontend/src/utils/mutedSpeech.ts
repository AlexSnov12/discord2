import { useEffect, useRef, useState } from 'react';
import { createTrackLevelSource } from './micProcessor.js';

/**
 * «Estás hablando con el micro silenciado» (A5), like Discord. While the microphone is muted, its
 * level is read every 100 ms: the native engine meters before the mute, and in the browser a
 * separate capture of the same device is opened only while muted (the published track is
 * disabled, so it reads silence). Nothing runs while the microphone is on.
 */

export const POLL_MS = 100;
/** Peak (0-1) that counts as talking: about −20 dBFS, well above a quiet room. */
export const TALK_PEAK = 0.1;
/** Polls in the window that must be loud: 300 ms of the last 500, so a single click is not speech. */
const WINDOW = 5;
const NEEDED = 3;
/** The warning stays up this long after the last detection. */
export const SHOW_MS = 3000;

/** Pure detector: feed one level per poll; true when it sounds like sustained speech. */
export function createMutedSpeechDetector() {
  const recent: boolean[] = [];
  return (level: number): boolean => {
    recent.push(level >= TALK_PEAK);
    if (recent.length > WINDOW) recent.shift();
    return recent.filter(Boolean).length >= NEEDED;
  };
}

export type LevelReader = () => number | Promise<number>;

/**
 * Browser level reader for the muted microphone: its own capture of `deviceId` (echo cancellation
 * on, so the call coming out of the speakers does not count). Released by `dispose`.
 */
export function createMutedMicReader(deviceId: string | undefined): { read: LevelReader; dispose: () => void } {
  let stream: MediaStream | null = null;
  let disposed = false;
  const level = createTrackLevelSource(() => stream?.getAudioTracks()[0]);
  void navigator.mediaDevices
    ?.getUserMedia({
      audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true },
    })
    .then(
      (s) => {
        if (disposed) s.getTracks().forEach((t) => t.stop());
        else stream = s;
      },
      () => undefined,
    );
  return {
    read: () => level.source(),
    dispose: () => {
      disposed = true;
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      level.dispose();
    },
  };
}

/**
 * True while the user seems to be talking with the microphone muted. `makeReader` is called when
 * the check starts (`active` turns true) and its `dispose` when it stops. `othersTalking` pauses
 * detection so the call heard through the speakers does not trigger it.
 */
export function useMutedSpeechWarning(
  active: boolean,
  makeReader: () => { read: LevelReader; dispose?: () => void },
  othersTalking: boolean,
): boolean {
  const [warn, setWarn] = useState(false);
  const othersRef = useRef(othersTalking);
  othersRef.current = othersTalking;
  useEffect(() => {
    if (!active) {
      setWarn(false);
      return;
    }
    const reader = makeReader();
    const detect = createMutedSpeechDetector();
    let lastHit = 0;
    let stopped = false;
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy) return;
      busy = true;
      void Promise.resolve(reader.read())
        .catch(() => 0)
        .then((level) => {
          busy = false;
          if (stopped) return;
          const now = Date.now();
          if (detect(othersRef.current ? 0 : level)) lastHit = now;
          setWarn(lastHit > 0 && now - lastHit < SHOW_MS);
        });
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      reader.dispose?.();
    };
    // makeReader is read once per activation on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  return warn;
}
