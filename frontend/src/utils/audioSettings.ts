/** DeepFilterNet3 (better, +30 ms) or RNNoise (lighter). The browser always uses RNNoise. */
export type AiNoiseModel = 'deepfilter' | 'rnnoise';

export interface AudioSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  noiseSuppression: boolean;
  rnnoiseEnabled: boolean;
  /** Native engine model used when `rnnoiseEnabled` ("Supresión de ruido IA") is on. */
  aiNoiseModel: AiNoiseModel;
  echoCancellation: boolean;
  autoGainControl: boolean;
  stereoMusicMode: boolean;
  /** Native engine voice filters (speech mode): 80 Hz high-pass, noise gate, clarity EQ. */
  voiceHighPass: boolean;
  voiceGate: boolean;
  voiceClarity: boolean;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  inputDeviceId: '',
  outputDeviceId: '',
  noiseSuppression: true,
  rnnoiseEnabled: false,
  aiNoiseModel: 'deepfilter',
  echoCancellation: true,
  autoGainControl: true,
  stereoMusicMode: false,
  voiceHighPass: true,
  voiceGate: true,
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
