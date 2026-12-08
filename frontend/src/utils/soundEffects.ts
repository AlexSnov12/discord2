import { feedback, primeFeedback, type FeedbackCue } from './feedback.js';

/** Voice cues, kept as a thin alias of the central feedback module (`utils/feedback.ts`). */
type SoundCue = Extract<
  FeedbackCue,
  'join' | 'leave' | 'mute' | 'unmute' | 'deafen' | 'undeafen' | 'peerJoin' | 'peerLeave'
>;

/** Call from a user gesture (e.g. clicking a voice channel) so later cues can play. */
export function primeVoiceCues(): void {
  primeFeedback();
}

export function playVoiceCue(cue: SoundCue): void {
  feedback(cue);
}
