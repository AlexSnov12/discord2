type SoundCue =
  | 'join'
  | 'leave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen'
  | 'peerJoin'
  | 'peerLeave';

let sharedCtx: AudioContext | null = null;
let unlockInstalled = false;

function createAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  // A closed context (device change, system sleep in some engines) can never play again.
  if (!sharedCtx || sharedCtx.state === 'closed') {
    try {
      sharedCtx = new AudioCtx({ latencyHint: 'interactive' });
    } catch {
      return null;
    }
  }
  return sharedCtx;
}

/**
 * Browsers start the context "suspended" until a user gesture, and it can suspend again
 * (sleep, output device change). Resume on every pointer/key press so cues that arrive
 * later from network events (someone joins) are not silently dropped.
 */
function installUnlock(): void {
  if (unlockInstalled || typeof document === 'undefined') return;
  unlockInstalled = true;
  const unlock = () => {
    const ctx = createAudioContext();
    if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
  };
  for (const ev of ['pointerdown', 'keydown', 'touchstart'] as const) {
    document.addEventListener(ev, unlock, { capture: true, passive: true });
  }
}

/** Context ready to play: waits (briefly) for resume instead of scheduling into a frozen clock. */
async function getRunningContext(): Promise<AudioContext | null> {
  installUnlock();
  const ctx = createAudioContext();
  if (!ctx) return null;
  if (ctx.state !== 'running') {
    await Promise.race([
      ctx.resume().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 300)),
    ]);
  }
  return ctx.state === 'running' ? ctx : null;
}

type Note = { freq: number; duration: number; delay: number; gain?: number; type?: OscillatorType };

function scheduleNotes(ctx: AudioContext, notes: Note[]): void {
  // Small lead so the first attack is never in the past by the time the graph runs.
  const now = ctx.currentTime + 0.03;

  for (const note of notes) {
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = note.type ?? 'sine';
    osc.frequency.setValueAtTime(note.freq, now + note.delay);

    const peak = note.gain ?? 0.08;
    amp.gain.setValueAtTime(0.0001, now + note.delay);
    amp.gain.exponentialRampToValueAtTime(peak, now + note.delay + 0.015);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.duration);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(now + note.delay);
    osc.stop(now + note.delay + note.duration + 0.02);
    osc.onended = () => {
      osc.disconnect();
      amp.disconnect();
    };
  }
}

function playToneSequence(notes: Note[]): void {
  const ctx = createAudioContext();
  if (ctx?.state === 'running') {
    scheduleNotes(ctx, notes);
    return;
  }
  void getRunningContext()
    .then((running) => running && scheduleNotes(running, notes))
    .catch(() => undefined);
}

/** Call from a user gesture (e.g. clicking a voice channel) so later cues can play. */
export function primeVoiceCues(): void {
  installUnlock();
  if (sharedCtx && sharedCtx.state !== 'running') void sharedCtx.resume().catch(() => undefined);
}

export function playVoiceCue(cue: SoundCue): void {
  try {
    switch (cue) {
      case 'join':
        playToneSequence([
          { freq: 440, duration: 0.09, delay: 0, gain: 0.08 },
          { freq: 587.33, duration: 0.14, delay: 0.08, gain: 0.09 },
        ]);
        break;
      case 'leave':
        playToneSequence([
          { freq: 523.25, duration: 0.09, delay: 0, gain: 0.08 },
          { freq: 349.23, duration: 0.15, delay: 0.08, gain: 0.08 },
        ]);
        break;
      case 'mute':
        playToneSequence([{ freq: 360, duration: 0.07, delay: 0, gain: 0.07, type: 'triangle' }]);
        break;
      case 'unmute':
        playToneSequence([{ freq: 540, duration: 0.07, delay: 0, gain: 0.07, type: 'triangle' }]);
        break;
      case 'deafen':
        playToneSequence([
          { freq: 420, duration: 0.06, delay: 0, gain: 0.07, type: 'triangle' },
          { freq: 300, duration: 0.09, delay: 0.06, gain: 0.07, type: 'triangle' },
        ]);
        break;
      case 'undeafen':
        playToneSequence([
          { freq: 340, duration: 0.06, delay: 0, gain: 0.07, type: 'triangle' },
          { freq: 520, duration: 0.09, delay: 0.06, gain: 0.07, type: 'triangle' },
        ]);
        break;
      case 'peerJoin':
        playToneSequence([
          { freq: 587.33, duration: 0.07, delay: 0, gain: 0.05 },
          { freq: 783.99, duration: 0.1, delay: 0.07, gain: 0.05 },
        ]);
        break;
      case 'peerLeave':
        playToneSequence([
          { freq: 659.25, duration: 0.07, delay: 0, gain: 0.05 },
          { freq: 493.88, duration: 0.1, delay: 0.07, gain: 0.05 },
        ]);
        break;
    }
  } catch {
    // Ignore audio errors in environments without Web Audio support
  }
}
