import { describe, it, expect } from 'vitest';
import { AudioPresets, Track } from 'livekit-client';
import {
  applyScreenShareJitterBuffer,
  SCREEN_SHARE_JITTER_BUFFER_MS,
  createVoiceRoomOptions,
  buildScreenShareOptions,
  buildScreenShareAudioPublishOptions,
  buildScreenShareAudioCapture,
  supportsRestrictOwnAudio,
  getScreenShareProfile,
  resolveScreenContentHint,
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
    const withAudio = buildScreenShareOptions(true, '720p30', false, true);
    expect(withAudio.systemAudio).toBe('include');
    expect(withAudio.resolution).toBeDefined();

    const withoutAudio = buildScreenShareOptions(false);
    expect(withoutAudio.audio).toBe(false);
    expect(withoutAudio.systemAudio).toBe('exclude');
  });

  it('removes our own playback (call voices) from the system audio with restrictOwnAudio when supported', () => {
    // Music quality: no voice processing at all, stereo, 48 kHz; the page's own audio is excluded.
    expect(buildScreenShareOptions(true, '720p30', false, true).audio).toEqual({
      echoCancellation: false,
      restrictOwnAudio: true,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
      sampleRate: 48000,
    });
  });

  it('falls back to echo cancellation (never echo) when restrictOwnAudio is missing (Opera, older Chrome)', () => {
    const audio = buildScreenShareOptions(true, '720p30', false, false).audio;
    expect(audio).toEqual({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 2,
      sampleRate: 48000,
    });
    expect(audio).not.toHaveProperty('restrictOwnAudio');
  });

  it('detects restrictOwnAudio from getSupportedConstraints', () => {
    expect(supportsRestrictOwnAudio({ restrictOwnAudio: true, echoCancellation: true })).toBe(true);
    expect(supportsRestrictOwnAudio({ echoCancellation: true })).toBe(false);
    expect(supportsRestrictOwnAudio(undefined)).toBe(false);
    const original = navigator.mediaDevices;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getSupportedConstraints: () => ({ restrictOwnAudio: true }) },
    });
    try {
      expect(buildScreenShareAudioCapture()).toMatchObject({ restrictOwnAudio: true, echoCancellation: false });
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: original });
    }
    expect(buildScreenShareAudioCapture()).toMatchObject({ echoCancellation: true });
  });

  it('publishes the stream audio as stereo music without DTX, whatever the mic settings are', () => {
    expect(buildScreenShareAudioPublishOptions()).toEqual({
      audioPreset: AudioPresets.musicHighQualityStereo,
      dtx: false,
      red: false,
      forceStereo: true,
    });
    expect(AudioPresets.musicHighQualityStereo.maxBitrate).toBeGreaterThanOrEqual(128_000);
    // The room defaults (used by the microphone) stay speech-tuned; the override must win.
    const roomDefaults = createVoiceRoomOptions().publishDefaults!;
    expect(roomDefaults.dtx).toBe(true);
    expect({ ...roomDefaults, ...buildScreenShareAudioPublishOptions() }).toMatchObject({
      dtx: false,
      forceStereo: true,
      audioPreset: AudioPresets.musicHighQualityStereo,
    });
  });

  it('uses game-friendly bitrates and maps game mode / 1080p60 to the motion hint', () => {
    expect(getScreenShareProfile('720p30').maxBitrate).toBe(2_500_000);
    expect(getScreenShareProfile('1080p30').maxBitrate).toBe(4_000_000);
    expect(getScreenShareProfile('1080p60').maxBitrate).toBe(6_000_000);
    expect(getScreenShareProfile('720p60')).toMatchObject({ height: 720, frameRate: 60, maxBitrate: 4_500_000 });
    expect(getScreenShareProfile('1080p60hq')).toMatchObject({ height: 1080, frameRate: 60, maxBitrate: 10_000_000 });
    expect(resolveScreenContentHint(false, '720p60')).toBe('motion');
    expect(resolveScreenContentHint(false, '1080p60hq')).toBe('motion');
    expect(resolveScreenContentHint(false, '720p30')).toBe('detail');
    expect(resolveScreenContentHint(true, '720p30')).toBe('motion');
    expect(resolveScreenContentHint(false, '1080p60')).toBe('motion');
    expect(buildScreenShareOptions(false, '1080p30', true).contentHint).toBe('motion');
    expect(buildScreenShareOptions(false, '1080p30').contentHint).toBe('detail');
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

  it('gives screen shares (and their audio) a deeper playout buffer, but not voice or camera', () => {
    const screen = { jitterBufferTarget: null as number | null };
    expect(applyScreenShareJitterBuffer(Track.Source.ScreenShare, screen)).toBe(true);
    expect(screen.jitterBufferTarget).toBe(SCREEN_SHARE_JITTER_BUFFER_MS);

    const screenAudio = { jitterBufferTarget: null as number | null };
    expect(applyScreenShareJitterBuffer(Track.Source.ScreenShareAudio, screenAudio)).toBe(true);
    expect(screenAudio.jitterBufferTarget).toBe(SCREEN_SHARE_JITTER_BUFFER_MS);

    const mic = { jitterBufferTarget: null as number | null };
    expect(applyScreenShareJitterBuffer(Track.Source.Microphone, mic)).toBe(false);
    expect(mic.jitterBufferTarget).toBeNull();
    expect(applyScreenShareJitterBuffer(Track.Source.Camera, { jitterBufferTarget: null })).toBe(false);

    // Browsers without jitterBufferTarget, or no receiver yet: no-op.
    expect(applyScreenShareJitterBuffer(Track.Source.ScreenShare, {})).toBe(false);
    expect(applyScreenShareJitterBuffer(Track.Source.ScreenShare, undefined)).toBe(false);
  });
});
