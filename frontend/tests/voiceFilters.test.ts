import { describe, it, expect, beforeEach } from 'vitest';
import { DEFAULT_AUDIO_SETTINGS, loadAudioSettings } from '../src/utils/audioSettings.js';
import { toNativeAudioSettings } from '../src/utils/nativeBridge.js';

describe('voice filters settings', () => {
  beforeEach(() => window.localStorage.clear());

  it('defaults: WebRTC noise suppression, high-pass and gate on, clarity off', () => {
    expect(toNativeAudioSettings(DEFAULT_AUDIO_SETTINGS).voice_filters).toEqual({
      noise_suppression: true,
      high_pass: true,
      gate: true,
      clarity: false,
    });
  });

  it('sends the chosen filters to the native engine', () => {
    const s = { ...DEFAULT_AUDIO_SETTINGS, noiseSuppression: false, voiceGate: false, voiceClarity: true };
    expect(toNativeAudioSettings(s).voice_filters).toEqual({
      noise_suppression: false,
      high_pass: true,
      gate: false,
      clarity: true,
    });
  });

  it('settings saved before the filters existed load with the defaults', () => {
    window.localStorage.setItem(
      'discord2.audioSettings',
      JSON.stringify({ rnnoiseEnabled: true, stereoMusicMode: false }),
    );
    const s = loadAudioSettings();
    expect(s.rnnoiseEnabled).toBe(true);
    expect(s.voiceHighPass).toBe(true);
    expect(s.voiceGate).toBe(true);
    expect(s.voiceClarity).toBe(false);
  });

  it('AI noise model: DeepFilterNet3 by default, RNNoise kept when chosen', () => {
    expect(DEFAULT_AUDIO_SETTINGS.aiNoiseModel).toBe('deepfilter');
    expect(toNativeAudioSettings({ ...DEFAULT_AUDIO_SETTINGS, rnnoiseEnabled: true }).ai_noise_model).toBe(
      'deepfilter',
    );
    expect(
      toNativeAudioSettings({ ...DEFAULT_AUDIO_SETTINGS, rnnoiseEnabled: true, aiNoiseModel: 'rnnoise' }),
    ).toMatchObject({ rnnoise_enabled: true, ai_noise_model: 'rnnoise' });
  });

  it('saved AI model is validated; settings from before it existed get DeepFilterNet3', () => {
    window.localStorage.setItem('discord2.audioSettings', JSON.stringify({ rnnoiseEnabled: true }));
    expect(loadAudioSettings().aiNoiseModel).toBe('deepfilter');
    window.localStorage.setItem('discord2.audioSettings', JSON.stringify({ aiNoiseModel: 'rnnoise' }));
    expect(loadAudioSettings().aiNoiseModel).toBe('rnnoise');
    window.localStorage.setItem('discord2.audioSettings', JSON.stringify({ aiNoiseModel: 'krisp' }));
    expect(loadAudioSettings().aiNoiseModel).toBe('deepfilter');
  });
});
