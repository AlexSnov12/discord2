import {
  AudioPresets,
  Track,
  VideoPresets,
  type RoomOptions,
  type ScreenShareCaptureOptions,
  type TrackPublishOptions,
  type VideoPreset,
} from 'livekit-client';
import { DEFAULT_AUDIO_SETTINGS, browserNoiseSuppression, type AudioSettings } from './audioSettings.js';

export type ScreenShareQuality = '720p30' | '720p60' | '1080p30' | '1080p60' | '1080p60hq';

const SCREEN_SHARE_PROFILES: Record<
  ScreenShareQuality,
  { width: number; height: number; frameRate: number; maxBitrate: number }
> = {
  // Measured with game content: 1.5 Mbps at 720p30 made VP8 drop to ~24 fps.
  '720p30': { width: 1280, height: 720, frameRate: 30, maxBitrate: 2_500_000 },
  // Games (2.5.1): the desktop engine encodes H.264 Constrained Baseline in hardware, which
  // needs ~0.07–0.1 bits per pixel to avoid blocks in dark, grainy scenes. A real test at
  // 1080p60 / 5 Mbps (0.04 bpp) was fluid but full of blocks. 720p60 at 6 Mbps ≈ 0.11 bpp.
  '720p60': { width: 1280, height: 720, frameRate: 60, maxBitrate: 6_000_000 },
  '1080p30': { width: 1920, height: 1080, frameRate: 30, maxBitrate: 5_000_000 },
  // 1080p60 at 8 Mbps ≈ 0.064 bpp. The desktop engine drops to 720p by itself when the
  // measured upload cannot carry it (native-client `resolution_adapt.rs`).
  '1080p60': { width: 1920, height: 1080, frameRate: 60, maxBitrate: 8_000_000 },
  // Needs ~12 Mbps of server egress per viewer (the VPN tunnel measured ~12 Mbps in total).
  '1080p60hq': { width: 1920, height: 1080, frameRate: 60, maxBitrate: 12_000_000 },
};

/** `motion` (games/video: keep fps) or `detail` (text/UI: keep sharpness). */
export type ScreenShareContentHint = 'motion' | 'detail';

/** Game mode always means motion; 60 fps profiles imply motion too. */
export function resolveScreenContentHint(
  gameMode: boolean,
  screenQuality: ScreenShareQuality = '720p30',
): ScreenShareContentHint {
  return gameMode || SCREEN_SHARE_PROFILES[screenQuality].frameRate >= 60 ? 'motion' : 'detail';
}

export function getScreenShareProfile(screenQuality: ScreenShareQuality = '720p30'): {
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
} {
  return { ...SCREEN_SHARE_PROFILES[screenQuality] };
}

// Lower simulcast tiers for web screen shares (ordered lowest to highest quality).
// Filtered strictly below the active profile height so 720p profiles only add h360
// (no duplicate 720p layer) while 1080p profiles publish h360 + h720 fallbacks.
const SCREEN_SHARE_SIMULCAST_LAYERS: readonly VideoPreset[] = [
  VideoPresets.h360,
  VideoPresets.h720,
];

function screenShareSimulcastLayersFor(screenQuality: ScreenShareQuality): VideoPreset[] {
  const { height } = SCREEN_SHARE_PROFILES[screenQuality];
  return SCREEN_SHARE_SIMULCAST_LAYERS.filter((layer) => layer.height < height);
}

/**
 * Builds LiveKit RoomOptions tuned for Discord 2:
 * - Voice at 48 kbps Opus (`AudioPresets.music`) with RED + DTX to match the native engine,
 *   or 128 kbps stereo without DTX/RED in stereo music mode
 * - Simulcast + Dynacast + AdaptiveStream to adapt smoothly to upload fluctuations
 */
export function createVoiceRoomOptions(
  audioSettings: AudioSettings = DEFAULT_AUDIO_SETTINGS,
  screenQuality: ScreenShareQuality = '720p30',
): RoomOptions {
  const screenProfile = SCREEN_SHARE_PROFILES[screenQuality];
  return {
    adaptiveStream: true,
    dynacast: true,
    stopLocalTrackOnUnpublish: true,
    audioCaptureDefaults: {
      ...(audioSettings.inputDeviceId ? { deviceId: audioSettings.inputDeviceId } : {}),
      echoCancellation: audioSettings.echoCancellation,
      noiseSuppression: browserNoiseSuppression(audioSettings),
      autoGainControl: audioSettings.autoGainControl,
      channelCount: audioSettings.stereoMusicMode ? 2 : 1,
      sampleRate: 48000,
    },
    ...(audioSettings.outputDeviceId
      ? { audioOutput: { deviceId: audioSettings.outputDeviceId } }
      : {}),
    videoCaptureDefaults: {
      resolution: VideoPresets.h720.resolution,
    },
    publishDefaults: {
      simulcast: true,
      videoCodec: 'h264',
      audioPreset: audioSettings.stereoMusicMode
        ? AudioPresets.musicHighQualityStereo
        : AudioPresets.music,
      dtx: !audioSettings.stereoMusicMode,
      red: !audioSettings.stereoMusicMode,
      forceStereo: audioSettings.stereoMusicMode,
      degradationPreference: 'maintain-framerate',
      videoEncoding: {
        maxBitrate: 1_200_000,
        maxFramerate: 30,
      },
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      screenShareEncoding: {
        maxBitrate: screenProfile.maxBitrate,
        maxFramerate: screenProfile.frameRate,
      },
      screenShareSimulcastLayers: screenShareSimulcastLayersFor(screenQuality),
    },
  };
}

/**
 * Capture of the shared system/tab audio: music and games, not a voice. Noise suppression and
 * auto gain stay off (they chop and pump the sound), and it stays stereo at 48 kHz. Our RNNoise
 * processor only ever goes on the microphone track.
 *
 * Echo: on Windows the shared *system* audio is a loopback of everything the PC plays, call
 * voices included, so viewers would hear themselves. `restrictOwnAudio` (recent Chrome/Edge)
 * removes what this page plays from the capture without touching the rest, so echo
 * cancellation can stay off and keep music quality. Where it is not supported (Opera, older
 * Chrome) echo cancellation goes back on: a bit less quality, but no echo.
 */
export const SCREEN_SHARE_AUDIO_CAPTURE = {
  noiseSuppression: false,
  autoGainControl: false,
  // Preferences only (`ideal`): a capture that cannot honour them must still start.
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48000 },
} as const;

type ScreenShareAudioConstraints = MediaTrackConstraints & { restrictOwnAudio?: boolean };

/** Whether the browser can drop its own playback from a display capture (`restrictOwnAudio`). */
export function supportsRestrictOwnAudio(supported?: Record<string, boolean | undefined>): boolean {
  return (supported ?? readSupportedConstraints())?.restrictOwnAudio === true;
}

/**
 * The browser's supported constraints, or undefined. Kept out of a default parameter on purpose:
 * esbuild lowered `navigator.mediaDevices?.getSupportedConstraints?.()` inside a default
 * parameter into code that referenced an out-of-scope temporary (`ReferenceError: n is not
 * defined` in production), which broke every screen share.
 */
function readSupportedConstraints(): Record<string, boolean | undefined> | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const devices = navigator.mediaDevices;
  if (!devices || typeof devices.getSupportedConstraints !== 'function') return undefined;
  return devices.getSupportedConstraints() as Record<string, boolean | undefined>;
}

/** Audio constraints for `getDisplayMedia`, according to what the browser supports. */
export function buildScreenShareAudioCapture(restrictOwnAudio = supportsRestrictOwnAudio()): ScreenShareAudioConstraints {
  return restrictOwnAudio
    ? { ...SCREEN_SHARE_AUDIO_CAPTURE, echoCancellation: false, restrictOwnAudio: true }
    : { ...SCREEN_SHARE_AUDIO_CAPTURE, echoCancellation: true };
}

/**
 * Audio publish overrides for a screen share. Without them the stream audio inherits the
 * room's microphone defaults (48 kbps mono with DTX and RED), which chops music and games.
 * - `musicHighQualityStereo`: 128 kbps Opus stereo.
 * - `dtx: false`: DTX drops "silent" frames, which cuts music and game sound.
 * - `red: false`: redundancy doubles the bitrate of a 128 kbps stream; LiveKit also turns it off
 *   for stereo tracks by default.
 * - `forceStereo: true`: Chrome does not always report `channelCount`, keep both channels.
 */
export function buildScreenShareAudioPublishOptions(): TrackPublishOptions {
  return {
    audioPreset: AudioPresets.musicHighQualityStereo,
    dtx: false,
    red: false,
    forceStereo: true,
  };
}

/**
 * Full publish options for a web screen share (`setScreenShareEnabled`'s third argument):
 * - Audio overrides (`buildScreenShareAudioPublishOptions`) for 128 kbps stereo without DTX/RED.
 * - `screenShareEncoding` from the active quality profile (overrides the Room's initial default).
 * - `degradationPreference` matching content hint (`maintain-framerate` for motion/games,
 *   `maintain-resolution` for detail/text).
 * - `screenShareSimulcastLayers` with lower tiers (`h360`, plus `h720` on 1080p profiles).
 */
export function buildScreenSharePublishOptions(
  screenQuality: ScreenShareQuality = '720p30',
  gameMode = false,
): TrackPublishOptions {
  const profile = SCREEN_SHARE_PROFILES[screenQuality];
  const contentHint = resolveScreenContentHint(gameMode, screenQuality);
  return {
    ...buildScreenShareAudioPublishOptions(),
    screenShareEncoding: {
      maxBitrate: profile.maxBitrate,
      maxFramerate: profile.frameRate,
    },
    degradationPreference:
      contentHint === 'motion' ? 'maintain-framerate' : 'maintain-resolution',
    screenShareSimulcastLayers: screenShareSimulcastLayersFor(screenQuality),
  };
}

export type ScreenShareAudioRequest = ScreenShareCaptureOptions['audio'];

export function buildScreenShareOptions(
  includeSystemAudio: boolean,
  screenQuality: ScreenShareQuality = '720p30',
  gameMode = false,
  restrictOwnAudio = supportsRestrictOwnAudio(),
): ScreenShareCaptureOptions {
  return buildScreenShareOptionsWithAudio(
    includeSystemAudio ? (buildScreenShareAudioCapture(restrictOwnAudio) as ScreenShareAudioRequest) : false,
    screenQuality,
    gameMode,
  );
}

/** Screen share capture options with an explicit audio request (see the fallback chain). */
export function buildScreenShareOptionsWithAudio(
  audio: ScreenShareAudioRequest,
  screenQuality: ScreenShareQuality = '720p30',
  gameMode = false,
): ScreenShareCaptureOptions {
  const profile = SCREEN_SHARE_PROFILES[screenQuality];
  return {
    audio,
    systemAudio: audio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    contentHint: resolveScreenContentHint(gameMode, screenQuality),
    resolution: {
      width: profile.width,
      height: profile.height,
      frameRate: profile.frameRate,
    },
  };
}

/**
 * Audio requests tried in order when sharing the screen, best quality first. A browser that
 * rejects a constraint (Opera, older or newer Chrome/Edge with `restrictOwnAudio`) gets the
 * next one; the last step shares video only.
 */
export function screenShareAudioAttempts(
  includeSystemAudio: boolean,
  restrictOwnAudio = supportsRestrictOwnAudio(),
): ScreenShareAudioRequest[] {
  if (!includeSystemAudio) return [false];
  const echoSafe = buildScreenShareAudioCapture(false) as ScreenShareAudioRequest;
  return restrictOwnAudio
    ? [buildScreenShareAudioCapture(true) as ScreenShareAudioRequest, echoSafe, true, false]
    : [echoSafe, true, false];
}

const errorName = (err: unknown): string =>
  err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';

/** The user closed the picker or denied permission: never retry, it is not a failure. */
export function isScreenShareCancel(err: unknown): boolean {
  return errorName(err) === 'NotAllowedError' || errorName(err) === 'AbortError';
}

const RETRYABLE_CAPTURE_ERRORS = new Set([
  'TypeError',
  'OverconstrainedError',
  'NotSupportedError',
  'NotReadableError',
  'NotFoundError',
]);

/** Capture errors that a simpler audio request may avoid. */
export function isRetryableScreenShareError(err: unknown): boolean {
  return err instanceof TypeError || RETRYABLE_CAPTURE_ERRORS.has(errorName(err));
}

/** "OverconstrainedError channelCount: …" — real name, constraint and message of an error. */
export function describeScreenShareError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (!err || typeof err !== 'object') return String(err ?? 'error desconocido');
  const e = err as { name?: unknown; message?: unknown; constraint?: unknown };
  return [e.name, e.constraint, e.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join(' ')
    .trim() || 'error desconocido';
}

type BrandInfo = { brand: string };

/** "Opera GX", "Opera" or null, from Client Hints brands or the user agent (`OPR/`). */
export function detectOperaBrowser(
  nav: { userAgent?: string; userAgentData?: { brands?: readonly BrandInfo[] } } | undefined = typeof navigator !==
  'undefined'
    ? (navigator as unknown as { userAgent?: string; userAgentData?: { brands?: readonly BrandInfo[] } })
    : undefined,
): 'Opera GX' | 'Opera' | null {
  const brands = nav?.userAgentData?.brands?.map((b) => b.brand) ?? [];
  const ua = nav?.userAgent ?? '';
  if (brands.includes('Opera GX') || /\bOPRGX\b|Opera GX|\(Edition GX/i.test(ua)) return 'Opera GX';
  if (brands.includes('Opera') || /\bOPR\//.test(ua)) return 'Opera';
  return null;
}

/** Extra advice for a failed or audio-less screen share in Opera / Opera GX. */
export function screenShareBrowserHint(opera = detectOperaBrowser()): string {
  return opera
    ? ` En ${opera} el audio del sistema puede fallar (o GX Control puede interferir): para compartirlo con la mejor calidad usa Chrome o Edge.`
    : '';
}

export interface ScreenShareAttemptResult {
  /** Audio request that worked. */
  audio: ScreenShareAudioRequest;
  /** Audio was wanted but only video could be shared. */
  audioLost: boolean;
  /** Errors of the attempts that failed before, already described. */
  failures: string[];
}

/**
 * Runs `start` with each audio request until one works. Stops at once on a cancel (rethrown)
 * or on an error a simpler request cannot fix (rethrown). Each failure goes to console.error.
 */
export async function startScreenShareWithFallback(
  attempts: readonly ScreenShareAudioRequest[],
  start: (audio: ScreenShareAudioRequest) => Promise<void>,
): Promise<ScreenShareAttemptResult> {
  const failures: string[] = [];
  for (let i = 0; i < attempts.length; i++) {
    const audio = attempts[i]!;
    try {
      await start(audio);
      return { audio, audioLost: Boolean(attempts[0]) && !audio, failures };
    } catch (err) {
      if (isScreenShareCancel(err)) throw err;
      failures.push(describeScreenShareError(err));
      console.error(`[screen-share] intento ${i + 1}/${attempts.length} falló`, { audio, error: err });
      if (!isRetryableScreenShareError(err) || i === attempts.length - 1) throw err;
    }
  }
  throw new Error('No screen share attempts');
}

export function resolveLiveKitServerUrl(
  explicitUrl?: string,
  loc: Pick<Location, 'protocol' | 'host'> = window.location,
): string {
  const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  if (!explicitUrl) {
    return `${wsProto}//${loc.host}/livekit`;
  }
  if (explicitUrl.startsWith('ws://') || explicitUrl.startsWith('wss://')) {
    return explicitUrl;
  }
  if (explicitUrl.startsWith('http://') || explicitUrl.startsWith('https://')) {
    return explicitUrl.replace(/^http/, 'ws');
  }
  const normalizedPath = explicitUrl.startsWith('/') ? explicitUrl : `/${explicitUrl}`;
  return `${wsProto}//${loc.host}${normalizedPath}`;
}

/**
 * Playout buffer for remote screen shares (and their system audio, to stay in sync).
 * The SFU sits behind a VPN with ~170 ms RTT: a lost packet's retransmission arrives after
 * WebRTC's default ~70 ms buffer has run dry, so the picture froze and then jumped. 400 ms
 * leaves room for one NACK round trip; voice keeps the default low-latency buffer.
 */
export const SCREEN_SHARE_JITTER_BUFFER_MS = 400;

type JitterBufferReceiver = { jitterBufferTarget?: number | null };

/** Applies {@link SCREEN_SHARE_JITTER_BUFFER_MS} to screen-share receivers. Returns whether it did. */
export function applyScreenShareJitterBuffer(
  source: string | undefined,
  receiver: JitterBufferReceiver | undefined,
): boolean {
  if (!receiver || !('jitterBufferTarget' in receiver)) return false;
  if (source !== Track.Source.ScreenShare && source !== Track.Source.ScreenShareAudio) return false;
  try {
    receiver.jitterBufferTarget = SCREEN_SHARE_JITTER_BUFFER_MS;
    return true;
  } catch {
    return false;
  }
}
