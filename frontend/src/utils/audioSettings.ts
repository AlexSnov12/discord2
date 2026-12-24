import { NOISE_INTENSITY_DB, type NoiseIntensity, type VoiceCleanerOptions } from './voiceCleaner.js';

/** DeepFilterNet3 (better, +30 ms) or RNNoise (lighter). The browser always uses RNNoise. */
export type AiNoiseModel = 'deepfilter' | 'rnnoise';
export type { NoiseIntensity };

export interface AudioSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  noiseSuppression: boolean;
  rnnoiseEnabled: boolean;
  /** Native engine model used when `rnnoiseEnabled` ("Supresión de ruido IA") is on. */
  aiNoiseModel: AiNoiseModel;
  /** How hard the AI suppression may lower the background (attenuation limit). */
  noiseIntensity: NoiseIntensity;
  echoCancellation: boolean;
  autoGainControl: boolean;
  stereoMusicMode: boolean;
  /** Native engine voice filters (speech mode): 80 Hz high-pass, noise gate, clarity EQ. */
  voiceHighPass: boolean;
  voiceGate: boolean;
  /** «Sitio con gente»: stricter voice gate of the browser/Android cleaner (`CROWDED_GATE_TUNING`). */
  voiceGateCrowded: boolean;
  voiceClarity: boolean;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  inputDeviceId: '',
  outputDeviceId: '',
  noiseSuppression: true,
  // On by default (DeepFilterNet3 in the native engine, RNNoise + voice gate in the browser and
  // on Android): measured in docs/pruebas-supresion-ruido.md.
  rnnoiseEnabled: true,
  aiNoiseModel: 'deepfilter',
  noiseIntensity: 'media',
  echoCancellation: true,
  autoGainControl: true,
  stereoMusicMode: false,
  voiceHighPass: true,
  voiceGate: true,
  voiceGateCrowded: false,
  voiceClarity: false,
};

const STORAGE_KEY = 'discord2.audioSettings';

export function loadAudioSettings(): AudioSettings {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AUDIO_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AudioSettings>;
    return {
      inputDeviceId: typeof parsed.inputDeviceId === 'string' ? parsed.inputDeviceId : '',
      outputDeviceId: typeof parsed.outputDeviceId === 'string' ? parsed.outputDeviceId : '',
      noiseSuppression:
        typeof parsed.noiseSuppression === 'boolean'
          ? parsed.noiseSuppression
          : DEFAULT_AUDIO_SETTINGS.noiseSuppression,
      rnnoiseEnabled:
        typeof parsed.rnnoiseEnabled === 'boolean'
          ? parsed.rnnoiseEnabled
          : DEFAULT_AUDIO_SETTINGS.rnnoiseEnabled,
      aiNoiseModel:
        parsed.aiNoiseModel === 'rnnoise' || parsed.aiNoiseModel === 'deepfilter'
          ? parsed.aiNoiseModel
          : DEFAULT_AUDIO_SETTINGS.aiNoiseModel,
      noiseIntensity:
        typeof parsed.noiseIntensity === 'string' && parsed.noiseIntensity in NOISE_INTENSITY_DB
          ? parsed.noiseIntensity
          : DEFAULT_AUDIO_SETTINGS.noiseIntensity,
      echoCancellation:
        typeof parsed.echoCancellation === 'boolean'
          ? parsed.echoCancellation
          : DEFAULT_AUDIO_SETTINGS.echoCancellation,
      autoGainControl:
        typeof parsed.autoGainControl === 'boolean'
          ? parsed.autoGainControl
          : DEFAULT_AUDIO_SETTINGS.autoGainControl,
      stereoMusicMode:
        typeof parsed.stereoMusicMode === 'boolean'
          ? parsed.stereoMusicMode
          : DEFAULT_AUDIO_SETTINGS.stereoMusicMode,
      voiceHighPass:
        typeof parsed.voiceHighPass === 'boolean' ? parsed.voiceHighPass : DEFAULT_AUDIO_SETTINGS.voiceHighPass,
      voiceGate: typeof parsed.voiceGate === 'boolean' ? parsed.voiceGate : DEFAULT_AUDIO_SETTINGS.voiceGate,
      voiceGateCrowded: parsed.voiceGateCrowded === true,
      voiceClarity:
        typeof parsed.voiceClarity === 'boolean' ? parsed.voiceClarity : DEFAULT_AUDIO_SETTINGS.voiceClarity,
    };
  } catch {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
}

export function saveAudioSettings(settings: AudioSettings): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

/** Options of the browser/Android voice cleaner (RNNoise + limit + gate) for these settings. */
export function voiceCleanerOptions(
  settings: Pick<AudioSettings, 'noiseIntensity' | 'voiceGate' | 'voiceGateCrowded'>,
): VoiceCleanerOptions {
  return { attenuationDb: noiseAttenuationDb(settings), gate: settings.voiceGate, crowded: settings.voiceGateCrowded };
}

/** Attenuation limit (dB) of the AI noise suppression for these settings. */
export function noiseAttenuationDb(settings: Pick<AudioSettings, 'noiseIntensity'>): number {
  return NOISE_INTENSITY_DB[settings.noiseIntensity] ?? NOISE_INTENSITY_DB.media;
}

/**
 * The browser's own noise suppression (WebRTC NS inside getUserMedia) is skipped while the AI
 * suppression runs: stacking both over-processes the voice (measured in
 * docs/pruebas-supresion-ruido.md). Music mode never uses either.
 */
export function browserNoiseSuppression(settings: Pick<AudioSettings, 'noiseSuppression' | 'rnnoiseEnabled'>): boolean {
  return settings.noiseSuppression && !settings.rnnoiseEnabled;
}
