import { describe, it, expect } from 'vitest';
import { AudioPresets } from 'livekit-client';
import {
  createVoiceRoomOptions,
  buildScreenShareOptions,
  resolveLiveKitServerUrl,
} from '../src/utils/voiceConfig.js';

describe('voiceConfig', () => {
  it('configures LiveKit Room with lightweight speech defaults, maintain-framerate, and H264', () => {
    const opts = createVoiceRoomOptions();

    expect(opts.adaptiveStream).toBe(true);
    expect(opts.dynacast).toBe(true);
    expect(opts.audioCaptureDefaults).toMatchObject({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    });
    expect(opts.publishDefaults).toMatchObject({
      simulcast: true,
      audioPreset: AudioPresets.speech,
      dtx: true,
      red: false,
      degradationPreference: 'maintain-framerate',
    });
    expect(opts.publishDefaults?.videoSimulcastLayers?.length).toBeGreaterThanOrEqual(2);
    expect(opts.publishDefaults?.screenShareSimulcastLayers).toEqual([]);
    expect(opts.publishDefaults?.videoCodec).toBe('h264');
  });

  it('builds screen share options with optional system audio and bandwidth-safe limits', () => {
    const withAudio = buildScreenShareOptions(true);
    expect(withAudio.audio).toBe(true);
    expect(withAudio.resolution).toBeDefined();

    const withoutAudio = buildScreenShareOptions(false);
    expect(withoutAudio.audio).toBe(false);
  });

  it('resolves LiveKit signaling URL from relative paths or explicit ws URLs', () => {
    expect(
      resolveLiveKitServerUrl(undefined, { protocol: 'https:', host: 'd2.duckdns.org:40001' }),
    ).toBe('wss://d2.duckdns.org:40001/livekit');

    expect(
      resolveLiveKitServerUrl('/livekit', { protocol: 'http:', host: 'localhost:5173' }),
    ).toBe('ws://localhost:5173/livekit');

    expect(
      resolveLiveKitServerUrl('wss://custom.example/livekit', { protocol: 'https:', host: 'ignored' }),
    ).toBe('wss://custom.example/livekit');
  });
});
