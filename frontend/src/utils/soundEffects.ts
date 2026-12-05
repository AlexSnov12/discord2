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

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedCtx) {
    sharedCtx = new AudioCtx();
  }
  if (sharedCtx.state === 'suspended') {
    void sharedCtx.resume().catch(() => undefined);
  }
  return sharedCtx;
}

function playToneSequence(
  notes: Array<{ freq: number; duration: number; delay: number; gain?: number; type?: OscillatorType }>,
): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  const now = ctx.currentTime;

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
  }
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
