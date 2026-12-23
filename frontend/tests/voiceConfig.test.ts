import { describe, it, expect, vi } from 'vitest';
import { AudioPresets, Track, VideoPresets } from 'livekit-client';
import {
  applyScreenShareJitterBuffer,
  SCREEN_SHARE_JITTER_BUFFER_MS,
  createVoiceRoomOptions,
  buildScreenShareOptions,
  buildScreenShareAudioPublishOptions,
  buildScreenSharePublishOptions,
  buildScreenShareAudioCapture,
  buildScreenShareOptionsWithAudio,
  describeScreenShareError,
  isScreenShareCancel,
  screenShareAudioAttempts,
  startScreenShareWithFallback,
  detectOperaBrowser,
  screenShareBrowserHint,
  supportsRestrictOwnAudio,
  getScreenShareProfile,
  resolveScreenContentHint,
  resolveLiveKitServerUrl,
  type ScreenShareQuality,
} from '../src/utils/voiceConfig.js';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings.js';

describe('voiceConfig', () => {
  it('configures LiveKit Room with music-grade voice + RED, maintain-framerate, simulcast layers, and H264', () => {
    const opts = createVoiceRoomOptions();

    expect(opts.adaptiveStream).toBe(true);
    expect(opts.dynacast).toBe(true);
    expect(opts.audioCaptureDefaults).toMatchObject({
      echoCancellation: true,
      // The AI suppression is on by default and replaces the browser's own.
      noiseSuppression: false,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
    });
    expect(
      createVoiceRoomOptions({ ...DEFAULT_AUDIO_SETTINGS, rnnoiseEnabled: false }).audioCaptureDefaults,
    ).toMatchObject({ noiseSuppression: true });
    expect(opts.publishDefaults).toMatchObject({
      simulcast: true,
      audioPreset: AudioPresets.music,
      dtx: true,
      red: true,
      forceStereo: false,
      degradationPreference: 'maintain-framerate',
    });
    expect(opts.publishDefaults?.videoSimulcastLayers?.length).toBeGreaterThanOrEqual(2);
    expect(opts.publishDefaults?.screenShareSimulcastLayers).toEqual([VideoPresets.h360]);
    expect(opts.publishDefaults?.videoCodec).toBe('h264');

    const opts1080 = createVoiceRoomOptions(DEFAULT_AUDIO_SETTINGS, '1080p60');
    expect(opts1080.publishDefaults?.screenShareSimulcastLayers).toEqual([
      VideoPresets.h360,
      VideoPresets.h720,
    ]);
  });

  it('switches voice publish defaults to 128 kbps stereo without DTX or RED in stereo music mode', () => {
    const opts = createVoiceRoomOptions({ ...DEFAULT_AUDIO_SETTINGS, stereoMusicMode: true });

    expect(opts.audioCaptureDefaults).toMatchObject({
      channelCount: 2,
      sampleRate: 48000,
    });
    expect(opts.publishDefaults).toMatchObject({
      audioPreset: AudioPresets.musicHighQualityStereo,
      dtx: false,
      red: false,
      forceStereo: true,
    });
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
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
    });
  });

  it('falls back to echo cancellation (never echo) when restrictOwnAudio is missing (Opera, older Chrome)', () => {
    const audio = buildScreenShareOptions(true, '720p30', false, false).audio;
    expect(audio).toEqual({
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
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
    // The room defaults (used by the microphone) stay voice-tuned; the override must win.
    const roomDefaults = createVoiceRoomOptions().publishDefaults!;
    expect(roomDefaults.dtx).toBe(true);
    expect(roomDefaults.red).toBe(true);
    expect({ ...roomDefaults, ...buildScreenShareAudioPublishOptions() }).toMatchObject({
      dtx: false,
      red: false,
      forceStereo: true,
      audioPreset: AudioPresets.musicHighQualityStereo,
    });
  });

  it('builds per-profile screen share publish options (encoding, degradationPreference, simulcast layers, audio)', () => {
    const cases: Array<{
      quality: ScreenShareQuality;
      gameMode: boolean;
      maxBitrate: number;
      maxFramerate: number;
      degradationPreference: 'maintain-resolution' | 'maintain-framerate';
      layers: (typeof VideoPresets)[keyof typeof VideoPresets][];
    }> = [
      {
        quality: '720p30',
        gameMode: false,
        maxBitrate: 2_500_000,
        maxFramerate: 30,
        degradationPreference: 'maintain-resolution',
        layers: [VideoPresets.h360],
      },
      {
        quality: '720p30',
        gameMode: true,
        maxBitrate: 2_500_000,
        maxFramerate: 30,
        degradationPreference: 'maintain-framerate',
        layers: [VideoPresets.h360],
      },
      {
        quality: '720p60',
        gameMode: false,
        maxBitrate: 6_000_000,
        maxFramerate: 60,
        degradationPreference: 'maintain-framerate',
        layers: [VideoPresets.h360],
      },
      {
        quality: '1080p30',
        gameMode: false,
        maxBitrate: 5_000_000,
        maxFramerate: 30,
        degradationPreference: 'maintain-resolution',
        layers: [VideoPresets.h360, VideoPresets.h720],
      },
      {
        quality: '1080p30',
        gameMode: true,
        maxBitrate: 5_000_000,
        maxFramerate: 30,
        degradationPreference: 'maintain-framerate',
        layers: [VideoPresets.h360, VideoPresets.h720],
      },
      {
        quality: '1080p60',
        gameMode: false,
        maxBitrate: 8_000_000,
        maxFramerate: 60,
        degradationPreference: 'maintain-framerate',
        layers: [VideoPresets.h360, VideoPresets.h720],
      },
      {
        quality: '1080p60hq',
        gameMode: false,
        maxBitrate: 12_000_000,
        maxFramerate: 60,
        degradationPreference: 'maintain-framerate',
        layers: [VideoPresets.h360, VideoPresets.h720],
      },
    ];

    for (const c of cases) {
      expect(buildScreenSharePublishOptions(c.quality, c.gameMode)).toEqual({
        audioPreset: AudioPresets.musicHighQualityStereo,
        dtx: false,
        red: false,
        forceStereo: true,
        screenShareEncoding: {
          maxBitrate: c.maxBitrate,
          maxFramerate: c.maxFramerate,
        },
        degradationPreference: c.degradationPreference,
        screenShareSimulcastLayers: c.layers,
      });
    }
  });

  it('uses game-friendly bitrates and maps game mode / 1080p60 to the motion hint', () => {
    expect(getScreenShareProfile('720p30').maxBitrate).toBe(2_500_000);
    expect(getScreenShareProfile('1080p30').maxBitrate).toBe(5_000_000);
    expect(getScreenShareProfile('1080p60').maxBitrate).toBe(8_000_000);
    expect(getScreenShareProfile('720p60')).toMatchObject({ height: 720, frameRate: 60, maxBitrate: 6_000_000 });
    expect(getScreenShareProfile('1080p60hq')).toMatchObject({ height: 1080, frameRate: 60, maxBitrate: 12_000_000 });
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

describe('cadena de reintentos al compartir pantalla', () => {
  const named = (name: string, message = '', extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), { name, ...extra });

  it('no pone restricciones de audio exactas (todas son preferencias)', () => {
    const audio = buildScreenShareAudioCapture(true) as Record<string, unknown>;
    expect(audio.channelCount).toEqual({ ideal: 2 });
    expect(audio.sampleRate).toEqual({ ideal: 48000 });
    for (const value of Object.values(audio)) {
      if (value && typeof value === 'object') {
        expect(value).not.toHaveProperty('exact');
        expect(value).not.toHaveProperty('min');
      }
    }
  });

  it('ordena los intentos: restrictOwnAudio → cancelación de eco → audio: true → solo vídeo', () => {
    const withRestrict = screenShareAudioAttempts(true, true);
    expect(withRestrict).toHaveLength(4);
    expect(withRestrict[0]).toMatchObject({ restrictOwnAudio: true, echoCancellation: false });
    expect(withRestrict[1]).toMatchObject({ echoCancellation: true });
    expect(withRestrict[1]).not.toHaveProperty('restrictOwnAudio');
    expect(withRestrict.slice(2)).toEqual([true, false]);
    expect(screenShareAudioAttempts(true, false)).toHaveLength(3);
    expect(screenShareAudioAttempts(false, true)).toEqual([false]);
    expect(buildScreenShareOptionsWithAudio(false).systemAudio).toBe('exclude');
    expect(buildScreenShareOptionsWithAudio(true).systemAudio).toBe('include');
  });

  it('reintenta con audio más simple ante errores de captura y acaba en solo vídeo', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tried: unknown[] = [];
    const errors = [
      named('OverconstrainedError', '', { constraint: 'channelCount' }),
      new TypeError('bad constraint'),
      named('NotReadableError', 'Could not start audio source'),
    ];
    const result = await startScreenShareWithFallback(screenShareAudioAttempts(true, true), async (audio) => {
      tried.push(audio);
      const err = errors.shift();
      if (err) throw err;
    });
    expect(tried).toHaveLength(4);
    expect(result.audio).toBe(false);
    expect(result.audioLost).toBe(true);
    expect(result.failures).toEqual([
      'OverconstrainedError channelCount',
      'TypeError bad constraint',
      'NotReadableError Could not start audio source',
    ]);
    expect(errSpy).toHaveBeenCalledTimes(3);
    errSpy.mockRestore();
  });

  it('se queda en el primer intento que funciona', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const start = vi.fn().mockRejectedValueOnce(named('NotSupportedError', 'restrictOwnAudio')).mockResolvedValue(undefined);
    const result = await startScreenShareWithFallback(screenShareAudioAttempts(true, true), start);
    expect(start).toHaveBeenCalledTimes(2);
    expect(result.audio).toMatchObject({ echoCancellation: true });
    expect(result.audioLost).toBe(false);
    errSpy.mockRestore();
  });

  it('una cancelación del usuario no se reintenta y se distingue de un fallo', async () => {
    for (const name of ['NotAllowedError', 'AbortError']) {
      const start = vi.fn().mockRejectedValue(named(name, 'Permission denied'));
      await expect(startScreenShareWithFallback(screenShareAudioAttempts(true, true), start)).rejects.toMatchObject({ name });
      expect(start).toHaveBeenCalledTimes(1);
      expect(isScreenShareCancel(named(name))).toBe(true);
    }
    expect(isScreenShareCancel(new TypeError('x'))).toBe(false);
  });

  it('un error que no es de captura no se reintenta', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const start = vi.fn().mockRejectedValue(named('PublishTrackError', 'publishing rejected'));
    await expect(startScreenShareWithFallback(screenShareAudioAttempts(true, true), start)).rejects.toMatchObject({
      name: 'PublishTrackError',
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(describeScreenShareError(named('PublishTrackError', 'publishing rejected'))).toBe('PublishTrackError publishing rejected');
    errSpy.mockRestore();
  });
});

describe('Opera GX al compartir pantalla', () => {
  const GX_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36 OPR/122.0.0.0';

  it('detecta Opera GX por Client Hints y Opera por el user agent', () => {
    expect(detectOperaBrowser({ userAgent: GX_UA, userAgentData: { brands: [{ brand: 'Opera GX' }, { brand: 'Chromium' }] } })).toBe('Opera GX');
    expect(detectOperaBrowser({ userAgent: GX_UA })).toBe('Opera');
    expect(detectOperaBrowser({ userAgent: 'Mozilla/5.0 Chrome/138.0.0.0 Safari/537.36 Edg/138.0' })).toBeNull();
    expect(screenShareBrowserHint('Opera GX')).toMatch(/Opera GX.*Chrome o Edge/);
    expect(screenShareBrowserHint(null)).toBe('');
  });

  it('sin restrictOwnAudio (Opera GX) la cadena empieza por la cancelación de eco y llega a solo vídeo', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const attempts = screenShareAudioAttempts(true, false);
    expect(attempts[0]).toMatchObject({ echoCancellation: true, channelCount: { ideal: 2 }, sampleRate: { ideal: 48000 } });
    const tried: unknown[] = [];
    const result = await startScreenShareWithFallback(attempts, async (audio) => {
      tried.push(audio);
      if (audio) throw Object.assign(new Error('Could not start audio source'), { name: 'NotReadableError' });
    });
    expect(tried).toEqual([attempts[0], true, false]);
    expect(result.audioLost).toBe(true);
    errSpy.mockRestore();
  });
});
