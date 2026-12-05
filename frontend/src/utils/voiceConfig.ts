import {
  AudioPresets,
  VideoPresets,
  type RoomOptions,
  type ScreenShareCaptureOptions,
} from 'livekit-client';
import { DEFAULT_AUDIO_SETTINGS, type AudioSettings } from './audioSettings.js';

export type ScreenShareQuality = '720p30' | '1080p30' | '1080p60';

const SCREEN_SHARE_PROFILES: Record<
  ScreenShareQuality,
  { width: number; height: number; frameRate: number; maxBitrate: number }
> = {
  '720p30': { width: 1280, height: 720, frameRate: 30, maxBitrate: 1_500_000 },
  '1080p30': { width: 1920, height: 1080, frameRate: 30, maxBitrate: 2_500_000 },
  '1080p60': { width: 1920, height: 1080, frameRate: 60, maxBitrate: 3_800_000 },
};

export function getScreenShareProfile(screenQuality: ScreenShareQuality = '720p30'): {
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
} {
  return { ...SCREEN_SHARE_PROFILES[screenQuality] };
}

/**
 * Builds LiveKit RoomOptions tuned for Discord 2:
 * - High-quality stereo Opus (96-128 kbps) with RED enabled for packet-loss resilience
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
      noiseSuppression: audioSettings.noiseSuppression,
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
        : AudioPresets.speech,
      dtx: !audioSettings.stereoMusicMode,
      red: audioSettings.stereoMusicMode,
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
      screenShareSimulcastLayers: [],
    },
  };
}

export function buildScreenShareOptions(
  includeSystemAudio: boolean,
  screenQuality: ScreenShareQuality = '720p30',
): ScreenShareCaptureOptions {
  const profile = SCREEN_SHARE_PROFILES[screenQuality];
  return {
    audio: includeSystemAudio,
    systemAudio: includeSystemAudio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    contentHint: screenQuality === '1080p60' ? 'motion' : 'detail',
    resolution: {
      width: profile.width,
      height: profile.height,
      frameRate: profile.frameRate,
    },
  };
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
