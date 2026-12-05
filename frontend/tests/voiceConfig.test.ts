import { describe, it, expect } from 'vitest';
import { AudioPresets, Track } from 'livekit-client';
import {
  applyScreenShareJitterBuffer,
  SCREEN_SHARE_JITTER_BUFFER_MS,
  createVoiceRoomOptions,
  buildScreenShareOptions,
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
    const withAudio = buildScreenShareOptions(true);
    expect(withAudio.audio).toBe(true);
    expect(withAudio.resolution).toBeDefined();

    const withoutAudio = buildScreenShareOptions(false);
    expect(withoutAudio.audio).toBe(false);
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
