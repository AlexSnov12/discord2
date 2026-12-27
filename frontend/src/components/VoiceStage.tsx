import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import {
  Room,
  RoomEvent,
  Track,
  ConnectionQuality,
  ConnectionState,
  DisconnectReason,
  VideoQuality,
  type LocalTrackPublication,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  type TrackPublication,
} from 'livekit-client';
import {
  Mic,
  MicOff,
  Headphones,
  Bluetooth,
  Ear,
  HeadphoneOff,
  Video,
  VideoOff,
  MonitorUp,
  MonitorOff,
  PhoneCall,
  PhoneOff,
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  EyeOff,
  Eye,
  Wifi,
  Smile,
  Users,
  Cpu,
  RotateCw,
} from 'lucide-react';
import { AdaptiveGrid } from './AdaptiveGrid.js';
import { ParticipantTile, type ParticipantCardModel } from './ParticipantTile.js';
import { StreamFrame } from './StreamFrame.js';
import { useScreenWakeLock } from '../utils/screenWakeLock.js';
import {
  StreamReactionButton,
  StreamReactionOverlay,
  useStreamReactions,
  type StreamReactionsConfig,
} from './StreamReactions.js';
import { useElementSize } from '../utils/useElementSize.js';
import { LOCAL_NATIVE_STREAM_KEY, isFullscreenSideStrip, isStreamAutoMuted } from '../utils/fullscreenStage.js';
import { streamIdFor, stripViewerSuffix } from '../utils/streamId.js';
import { encoderFallbackNotice, type EncoderFallbackNotice } from '../utils/encoderFallback.js';
import {
  applyNativeDeviceEvent,
  applyNativeDeviceStatus,
  nativeDeviceNotices,
  nativeDeviceStatusLabel,
  NATIVE_DEVICES_OK,
  type NativeAudioDevices,
} from '../utils/nativeAudioDevices.js';
import { micStartFailureMessage } from '../utils/micUnavailable.js';
import { useStageFullscreen } from '../utils/useStageFullscreen.js';
import { useScreenShareSuggestion } from '../utils/useScreenShareSuggestion.js';
import { useScreenShareReception } from '../utils/useScreenShareReception.js';
import { formatReceivedStats } from '../utils/screenShareQuality.js';
import { api } from '../api/client.js';
import type { Channel, PresenceUser, StickerReaction, User } from '../types/discord.js';
import { EmptyState } from './ui/EmptyState.js';
import { StickerPicker } from './StickerPicker.js';
import {
  ScreenShareMenu,
  hasSavedScreenShareSettings,
  loadScreenShareSettings,
  saveScreenShareSettings,
  summarizeScreenShareSettings,
  type ScreenShareSettings,
} from './ScreenShareMenu.js';
import {
  ScreenSourcePickerModal,
  mergeCaptureThumbnails,
  type ScreenShareAudioScope,
} from './ScreenSourcePickerModal.js';
import { StickerReactionLayer, StickerSoundControl, useCooldownSeconds } from './StickerReactionLayer.js';
import {
  applyScreenShareJitterBuffer,
  buildScreenShareOptionsWithAudio,
  buildScreenSharePublishOptions,
  describeScreenShareError,
  isScreenShareCancel,
  screenShareBrowserHint,
  screenShareAudioAttempts,
  startScreenShareWithFallback,
  createVoiceRoomOptions,
  getScreenShareProfile,
  resolveLiveKitServerUrl,
  resolveScreenContentHint,
  type ScreenShareQuality,
} from '../utils/voiceConfig.js';
import { playVoiceCue } from '../utils/soundEffects.js';
import { feedback } from '../utils/feedback.js';
import { DEFAULT_AUDIO_SETTINGS, browserNoiseSuppression, voiceCleanerOptions, type AudioSettings } from '../utils/audioSettings.js';
import { NATIVE_ENGINE_LOST_MESSAGE, engineLostRecently, waitForNativeEngine } from '../utils/nativeRestart.js';
import {
  MIC_PROCESSOR_NAMES,
  createMicProcessor,
  createTrackLevelSource,
  micNeedsProcessor,
  setMicLevelSource,
  type MicProcessor,
} from '../utils/micProcessor.js';
import { VolumeSlider } from './ui/VolumeSlider.js';
import { MixerMenu } from './MixerMenu.js';
import { sliderToGain, VOICE_SLIDER_MAX } from '../utils/volumeCurve.js';
import {
  DEFAULT_STREAM_VOLUME,
  setParticipantVolumePref,
  setStreamVolumePref,
  useListeningPrefs,
} from '../utils/listeningPrefs.js';
import { voicePlayback, type VoiceChannel } from '../utils/voicePlayback.js';
import { setRemoteSpeaking, useDuckFactor } from '../utils/playlistDucking.js';
import { publishOverlayTopic } from '../overlay/feed.js';
import { TOPIC_VOICE, type OverlayVoiceTopic } from '../overlay/topics.js';
import {
  getDesktopCaptureThumbnails,
  isCaptureSourceGone,
  isViewerParticipant,
  isLinuxDesktop,
  isWindowsDesktop,
  NATIVE_ENGINE_OUTDATED_MESSAGE,
  nativeBridge,
  nativeProtocolCompatibility,
  parseNativeParticipants,
  toNativeAudioSettings,
  type NativeBridgeEvent,
  type NativeStatus,
  type NativeCaptureSource,
  type NativeParticipant,
} from '../utils/nativeBridge.js';
import { useAppWindowVisible } from '../utils/windowVisibility.js';
import {
  isAndroidShell,
  setAndroidCallMuted,
  useAndroidAudioRoutes,
  useAndroidCallService,
  type AndroidAudioRoute,
} from '../utils/androidShell.js';

const ROUTE_LABEL: Record<AndroidAudioRoute, string> = {
  speaker: 'Altavoz',
  earpiece: 'Auricular',
  wired: 'Con cable',
  bluetooth: 'Bluetooth',
};
import { shouldAutoReconnect, useVoiceReconnect } from '../utils/useVoiceReconnect.js';
import { createMutedMicReader, useMutedSpeechWarning } from '../utils/mutedSpeech.js';
import {
  hasDesktopVoiceHotkeys,
  loadVoiceHotkeys,
  onDesktopVoiceHotkey,
  setDesktopVoiceHotkeys,
  subscribeVoiceHotkeys,
} from '../utils/desktopShell.js';
import { diag, diagLogger, errorFields } from '../utils/diagLog.js';
import { logNativeEvent, recentCallStats, startCallStats } from '../utils/voiceDiag.js';
import { ReportProblemButton, type ProblemCategory } from './ReportProblemButton.js';

interface VoiceStageProps {
  channel: Channel;
  compact: boolean;
  audioSettings?: AudioSettings;
  onExpand: () => void;
  onLeave: () => void;
  onRingAll?: () => void;
  /** Presence list; supplies each participant's avatar (LiveKit identity is `user-<id>`). */
  onlineUsers?: PresenceUser[];
  /** Sticker reactions (optional so the stage works without them). */
  stickers?: {
    user: User | null;
    subscribe: (listener: (reaction: StickerReaction) => void) => () => void;
    onReact: (stickerId: string, streamId?: string) => void;
    cooldownUntil: number;
    /**
     * Objetivo de las reacciones enviadas desde la barra compacta (fuera de la sala): `null`
     * o ausente = reacción general al canal de voz; p. ej. `PLAYLIST_STREAM_ID` en la lista.
     */
    dockTargetStreamId?: string | null;
    /** streamIds que ya muestra otra capa visible (p. ej. el reproductor de la lista). */
    shownElsewhere?: readonly string[];
    /** Avisa del ensordecido local para que otras capas silencien también los stickers. */
    onDeafenedChange?: (deafened: boolean) => void;
  };
}

export interface TrackEntry {
  key: string;
  participantIdentity: string;
  participantName: string;
  isLocal: boolean;
  source: Track.Source;
  track: Track;
}

const EMPTY_PRESENCE: PresenceUser[] = [];

/** Keep unchanged rows of a plain UI snapshot, including the original media references. */
function reuseSnapshotRows<T extends object>(previous: T[], next: T[], keyOf: (row: T) => string): T[] {
  const byKey = new Map(previous.map((row) => [keyOf(row), row]));
  const rows = next.map((row) => {
    const old = byKey.get(keyOf(row));
    if (!old) return row;
    const keys = Object.keys(row) as Array<keyof T>;
    return keys.length === Object.keys(old).length && keys.every((key) => Object.is(old[key], row[key]))
      ? old : row;
  });
  return rows.length === previous.length && rows.every((row, index) => row === previous[index]) ? previous : rows;
}

/** The SDK participants themselves are mutable. Capture the fields the UI reads. */
function participantSnapshot(participants: Participant[]): ParticipantCardModel[] {
  return participants.map((p) => ({
    identity: p.identity,
    name: p.name || p.identity,
    isLocal: p.isLocal,
    micEnabled: p.isMicrophoneEnabled,
    screenSharing: p.isScreenShareEnabled ?? false,
  }));
}

function screenShareQualityLabel(quality: ScreenShareQuality): string {
  const p = getScreenShareProfile(quality);
  return `${p.height}p · ${p.frameRate} fps · ${(p.maxBitrate / 1_000_000).toFixed(1)} Mbps`;
}

/**
 * Shown in native mode while *you* broadcast. Preview sources, best first:
 *  1. `previewTrack`: your own screen share received back from LiveKit through the viewer
 *     session, capped to the native engine's low simulcast layer (needs WebRTC, e.g. Electron).
 *  2. `previewUrl`: throttled still frames sent by the native engine over the bridge.
 *  3. A status card until either arrives.
 */
export function LocalNativeBroadcastTile({
  qualityLabel,
  systemAudio,
  applicationAudio = false,
  encoderNotice = null,
  previewTrack,
  previewUrl,
  isFullscreen = false,
  isHiddenByFullscreen = false,
  participantsPanelOpen = false,
  onToggleFullscreen,
  onToggleParticipantsPanel,
  onStop,
  reactions,
}: {
  qualityLabel: string;
  systemAudio: boolean;
  applicationAudio?: boolean;
  /** El motor cayó a codificar por CPU (`screen_share_encoder_fallback`). */
  encoderNotice?: EncoderFallbackNotice | null;
  previewTrack: Track | null;
  previewUrl: string | null;
  isFullscreen?: boolean;
  isHiddenByFullscreen?: boolean;
  participantsPanelOpen?: boolean;
  onToggleFullscreen?: () => void;
  onToggleParticipantsPanel?: () => void;
  onStop: () => void;
  reactions?: StreamReactionsConfig;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { pickerOpen, cooldownSec, closePicker, togglePicker } = useStreamReactions(
    reactions,
    isHiddenByFullscreen,
  );

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !previewTrack) return;
    previewTrack.attach(el);
    return () => {
      previewTrack.detach(el);
    };
  }, [previewTrack]);

  const hasPreview = Boolean(previewTrack || previewUrl);
  const audioSourceLabel = applicationAudio ? 'audio de la aplicación' : 'audio del sistema';
  const systemAudioLabel = systemAudio
    ? (applicationAudio ? 'Audio de la aplicación' : 'Audio del sistema')
    : `Sin ${audioSourceLabel}`;

  const encoderBadge = encoderNotice ? (
    <span className="pill-quality is-warning" role="status" title={encoderNotice.detail}>
      <Cpu size={12} aria-hidden="true" />
      {encoderNotice.label}
    </span>
  ) : null;

  const liveBadge = (
    <span className="local-broadcast-live">
      <span className="live-dot" aria-hidden="true" />
      En directo
    </span>
  );

  const participantsToggleButton =
    isFullscreen && onToggleParticipantsPanel ? (
      <button
        type="button"
        className={`icon-btn-sm ${participantsPanelOpen ? 'active' : ''}`.trim()}
        onClick={onToggleParticipantsPanel}
        aria-label={participantsPanelOpen ? 'Ocultar participantes' : 'Mostrar participantes'}
        aria-pressed={participantsPanelOpen}
        title={participantsPanelOpen ? 'Ocultar participantes (P)' : 'Mostrar participantes (P)'}
      >
        <Users size={14} aria-hidden="true" />
      </button>
    ) : null;

  const reactionButton = reactions ? (
    <StreamReactionButton
      pickerOpen={pickerOpen}
      cooldownSec={cooldownSec}
      onToggle={togglePicker}
    />
  ) : null;

  const fullscreenButton = (
    <button
      type="button"
      className={`icon-btn-sm ${isFullscreen ? 'active' : ''}`.trim()}
      onClick={() => onToggleFullscreen?.()}
      aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
      title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
    >
      {isFullscreen ? (
        <Minimize2 size={14} aria-hidden="true" />
      ) : (
        <Maximize2 size={14} aria-hidden="true" />
      )}
    </button>
  );

  return (
    <StreamFrame
      className={`video-tile video-tile-screen local-broadcast-tile${
        hasPreview ? ' has-preview' : ''
      }${isHiddenByFullscreen ? ' is-hidden-by-fullscreen' : ''}${
        pickerOpen ? ' is-picker-open' : ''
      }`}
      role="status"
      ariaLabel="Tu transmisión de pantalla está activa"
      topLeft={liveBadge}
      hold={pickerOpen}
      alwaysVisible={!hasPreview}
      overlay={
        reactions ? (
          <StreamReactionOverlay
            reactions={reactions}
            pickerOpen={pickerOpen}
            cooldownSec={cooldownSec}
            onClosePicker={closePicker}
          />
        ) : undefined
      }
      bar={
        hasPreview ? (
          <div className="stream-bar-content">
            <span className="stream-bar-title">Tu transmisión · Pantalla (Motor nativo)</span>
            <div className="stream-bar-actions">
              <span className="pill-quality">{qualityLabel}</span>
              <span className={`pill-quality ${systemAudio ? '' : 'is-muted'}`}>
                {systemAudioLabel}
              </span>
              {encoderBadge}
              {participantsToggleButton}
              {reactionButton}
              {fullscreenButton}
              <button type="button" className="btn-danger btn-sm" onClick={onStop}>
                <MonitorOff size={14} aria-hidden="true" />
                Dejar de compartir
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      {previewTrack ? (
        <video
          ref={videoRef}
          className="local-broadcast-preview"
          autoPlay
          playsInline
          muted
          aria-label="Vista previa de tu transmisión"
        />
      ) : previewUrl ? (
        <img className="local-broadcast-preview" src={previewUrl} alt="Vista previa de tu transmisión" />
      ) : (
        <div className="local-broadcast-body">
          <MonitorUp size={34} className="local-broadcast-icon" aria-hidden="true" />
          <strong className="local-broadcast-title">Tu transmisión · Pantalla (Motor nativo)</strong>
          <div className="local-broadcast-badges">
            <span className="pill-quality">{qualityLabel}</span>
            <span className={`pill-quality ${systemAudio ? '' : 'is-muted'}`}>
              {systemAudio ? (
                <Volume2 size={12} aria-hidden="true" />
              ) : (
                <VolumeX size={12} aria-hidden="true" />
              )}{' '}
              {systemAudioLabel}
            </span>
            {encoderBadge}
          </div>
          <div className="local-broadcast-body-actions">
            {participantsToggleButton}
            {reactionButton}
            {fullscreenButton}
            <button type="button" className="btn-danger btn-sm" onClick={onStop}>
              <MonitorOff size={14} aria-hidden="true" />
              Dejar de compartir
            </button>
          </div>
        </div>
      )}
    </StreamFrame>
  );
}

interface RemoteStreamMeta {
  key: string;
  participantIdentity: string;
  participantName: string;
  source: Track.Source;
  isSubscribed: boolean;
  pub: RemoteTrackPublication;
}

interface VoiceParticipantTileProps extends ParticipantCardModel {
  avatarSrc?: string | null;
  isSpeaking: boolean;
  isMuted: boolean;
  volume: number;
  onToggleMute: (identity: string) => void;
  onVolumeChange: (identity: string, volume: number) => void;
}

const VoiceParticipantTile = memo(function VoiceParticipantTile({
  avatarSrc, isSpeaking, isMuted, volume, onToggleMute, onVolumeChange, ...participant
}: VoiceParticipantTileProps) {
  return (
    <ParticipantTile
      participant={participant}
      avatarSrc={avatarSrc}
      isSpeaking={isSpeaking}
      isMuted={isMuted}
      volume={volume}
      onToggleMute={() => onToggleMute(participant.identity)}
      onVolumeChange={(next) => onVolumeChange(participant.identity, next)}
    />
  );
});

export function TrackVideoTile({
  entry,
  isSpeaking,
  isPinned,
  isMuted,
  volume,
  isFullscreen = false,
  isHiddenByFullscreen = false,
  participantsPanelOpen = false,
  onTogglePin,
  onToggleMute,
  onVolumeChange,
  onToggleFullscreen,
  onToggleParticipantsPanel,
  onHide,
  reactions,
}: {
  entry: TrackEntry;
  isSpeaking: boolean;
  isPinned: boolean;
  isMuted: boolean;
  volume: number;
  isFullscreen?: boolean;
  isHiddenByFullscreen?: boolean;
  participantsPanelOpen?: boolean;
  onTogglePin: () => void;
  onToggleMute: () => void;
  onVolumeChange: (vol: number) => void;
  onToggleFullscreen?: () => void;
  onToggleParticipantsPanel?: () => void;
  onHide: () => void;
  reactions?: StreamReactionsConfig;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const { pickerOpen, cooldownSec, closePicker, togglePicker } = useStreamReactions(
    reactions,
    isHiddenByFullscreen,
  );

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    entry.track.attach(el);
    return () => {
      entry.track.detach(el);
    };
  }, [entry.track]);

  const isScreen = entry.source === Track.Source.ScreenShare;
  // Mirando la pantalla o la cámara de otro: que el monitor o el móvil no se apaguen.
  useScreenWakeLock(!entry.isLocal && !isHiddenByFullscreen);
  // Pantallas remotas: capa completa en cuanto el mosaico es útil + lo recibido de verdad.
  const received = useScreenShareReception(
    entry.track,
    videoRef,
    isScreen && !entry.isLocal,
    entry.participantName,
  );

  return (
    <StreamFrame
      className={`video-tile ${isScreen ? 'video-tile-screen' : ''} ${
        isSpeaking ? 'speaking' : ''
      } ${isPinned ? 'is-pinned' : ''} ${
        isHiddenByFullscreen ? 'is-hidden-by-fullscreen' : ''
      } ${pickerOpen ? 'is-picker-open' : ''}`.trim()}
      hold={pickerOpen}
      overlay={
        reactions ? (
          <StreamReactionOverlay
            reactions={reactions}
            pickerOpen={pickerOpen}
            cooldownSec={cooldownSec}
            onClosePicker={closePicker}
          />
        ) : undefined
      }
      bar={
        <div className="stream-bar-content tile-label">
          <span className="stream-bar-title">
            {entry.participantName}
            {entry.isLocal ? ' (Tú)' : ''}
            {isScreen ? ' · Pantalla' : ''}
          </span>
          <div className="tile-controls">
            {received && (
              <span
                className="pill-quality stream-received-stats"
                title="Recibido ahora: resolución, fotogramas por segundo y bitrate"
                aria-label={`Recibido: ${formatReceivedStats(received)}`}
              >
                {formatReceivedStats(received)}
              </span>
            )}
            {!entry.isLocal && (
              <>
                <button
                  type="button"
                  className={`icon-btn-sm ${isMuted ? 'is-off' : ''}`}
                  onClick={onToggleMute}
                  title={
                    isScreen
                      ? isMuted
                        ? 'Activar audio de la transmisión'
                        : 'Silenciar transmisión'
                      : isMuted
                        ? 'Activar audio de este usuario'
                        : 'Silenciar a este usuario'
                  }
                >
                  {isMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                </button>
                <VolumeSlider
                  value={isMuted ? 0 : volume}
                  max={VOICE_SLIDER_MAX}
                  onChange={onVolumeChange}
                  className="tile-volume-slider"
                  label={
                    isScreen
                      ? `Volumen de la transmisión de ${entry.participantName}`
                      : `Volumen de ${entry.participantName}`
                  }
                />
              </>
            )}
            <button
              type="button"
              className={`icon-btn-sm ${isPinned ? 'active' : ''}`}
              onClick={onTogglePin}
              title={isPinned ? 'Desfijar transmisión' : 'Fijar transmisión en grande'}
            >
              {isPinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
            {isFullscreen && onToggleParticipantsPanel && (
              <button
                type="button"
                className={`icon-btn-sm ${participantsPanelOpen ? 'active' : ''}`.trim()}
                onClick={onToggleParticipantsPanel}
                aria-label={participantsPanelOpen ? 'Ocultar participantes' : 'Mostrar participantes'}
                aria-pressed={participantsPanelOpen}
                title={
                  participantsPanelOpen
                    ? 'Ocultar participantes (P)'
                    : 'Mostrar participantes (P)'
                }
              >
                <Users size={14} aria-hidden="true" />
              </button>
            )}
            {reactions && (
              <StreamReactionButton
                pickerOpen={pickerOpen}
                cooldownSec={cooldownSec}
                onToggle={togglePicker}
              />
            )}
            <button
              type="button"
              className={`icon-btn-sm ${isFullscreen ? 'active' : ''}`.trim()}
              onClick={() => onToggleFullscreen?.()}
              aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
              title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
            >
              {isFullscreen ? (
                <Minimize2 size={14} aria-hidden="true" />
              ) : (
                <Maximize2 size={14} aria-hidden="true" />
              )}
            </button>
            {!entry.isLocal && (
              <button
                type="button"
                className="icon-btn-sm"
                onClick={onHide}
                title="Ocultar transmisión"
              >
                <EyeOff size={14} />
              </button>
            )}
          </div>
        </div>
      }
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={entry.isLocal}
        className="tile-video"
      />
    </StreamFrame>
  );
}

const RemoteAudioRenderer = memo(function RemoteAudioRenderer({
  entry,
  gain,
  masterGain,
  leveling,
  deafened,
  autoMuted = false,
  outputDeviceId,
}: {
  entry: TrackEntry;
  /** Linear gain of this person/stream (`sliderToGain` of the slider), may exceed 1. */
  gain: number;
  /** General linear gain of this kind of audio (voices or streams), multiplied in. */
  masterGain: number;
  /** Per-voice leveling (only microphones; stream audio is left alone). */
  leveling: boolean;
  deafened: boolean;
  /** Silencio automático (otra transmisión en pantalla completa); no altera `gain`. */
  autoMuted?: boolean;
  outputDeviceId: string;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const channelRef = useRef<VoiceChannel | null>(null);
  const effectiveGain = deafened || autoMuted ? 0 : Math.max(0, gain * masterGain);
  const gainRef = useRef(effectiveGain);
  gainRef.current = effectiveGain;
  const levelingRef = useRef(leveling);
  levelingRef.current = leveling;
  // Web Audio only when it is needed (boost above 100 % or leveling): at 100 % or less the
  // plain element keeps playing exactly as before (browser echo cancellation included).
  const useWebAudio = leveling || gain * masterGain > 1.0001;

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    entry.track.attach(el);
    return () => {
      entry.track.detach(el);
    };
  }, [entry.track]);

  useEffect(() => {
    const el = audioRef.current;
    const mst = entry.track.mediaStreamTrack;
    if (!el || !useWebAudio || !mst) return;
    // The element keeps consuming the stream, muted, because Chrome needs that to feed
    // remote WebRTC audio into Web Audio.
    const channel = voicePlayback.attach(mst, { gain: gainRef.current, leveling: levelingRef.current });
    if (!channel) return;
    channelRef.current = channel;
    el.muted = true;
    return () => {
      channel.dispose();
      if (channelRef.current === channel) channelRef.current = null;
    };
  }, [entry.track, useWebAudio]);

  useEffect(() => {
    const el = audioRef.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!el) return;
    const channel = channelRef.current;
    if (channel) {
      channel.setGain(effectiveGain);
      el.muted = true;
      return;
    }
    // (effectiveGain already includes masterGain.)
    // Plain element (no boost, or no Web Audio here): caps at 100 %. Muting leaves `volume` alone.
    const clamped = Math.min(1, Math.max(0, gain * masterGain));
    el.muted = deafened || autoMuted || clamped === 0;
    el.volume = clamped;
    if (outputDeviceId && typeof el.setSinkId === 'function') {
      void el.setSinkId(outputDeviceId).catch(() => undefined);
    }
  }, [effectiveGain, gain, deafened, autoMuted, masterGain, outputDeviceId, entry.track, useWebAudio]);

  useEffect(() => {
    channelRef.current?.setLeveling(leveling);
  }, [leveling, entry.track]);

  return <audio ref={audioRef} autoPlay playsInline />;
});

type VoiceTrackTileProps = Omit<ComponentProps<typeof TrackVideoTile>,
  'onTogglePin' | 'onToggleMute' | 'onVolumeChange' | 'onToggleFullscreen' | 'onHide' | 'reactions'> & {
  onTogglePin: (key: string) => void;
  onToggleMute: (identity: string) => void;
  onVolumeChange: (identity: string, volume: number) => void;
  onToggleFullscreen: (key: string) => void;
  onHide: (entry: TrackEntry) => void;
  reactions?: Omit<StreamReactionsConfig, 'streamId'>;
};

const VoiceTrackTile = memo(function VoiceTrackTile({
  entry, onTogglePin, onToggleMute, onVolumeChange, onToggleFullscreen, onHide, reactions, ...props
}: VoiceTrackTileProps) {
  return (
    <TrackVideoTile
      {...props}
      entry={entry}
      onTogglePin={() => onTogglePin(entry.key)}
      onToggleMute={() => onToggleMute(entry.participantIdentity)}
      onVolumeChange={(volume) => onVolumeChange(entry.participantIdentity, volume)}
      onToggleFullscreen={() => onToggleFullscreen(entry.key)}
      onHide={() => onHide(entry)}
      reactions={reactions ? { ...reactions, streamId: streamIdFor(entry.participantIdentity, entry.source) } : undefined}
    />
  );
});

const MemoLocalNativeBroadcastTile = memo(LocalNativeBroadcastTile);

type MicTrack = {
  setProcessor?: (p: unknown) => Promise<void>;
  stopProcessor?: () => Promise<void>;
  getProcessor?: () => { name?: string; setCleanerOptions?: MicProcessor['setCleanerOptions'] } | undefined;
};

/**
 * Puts the right microphone processor on the track (AI cleaner + gain, gain only, or none);
 * intensity and gate changes reach a running cleaner without rebuilding it.
 */
async function syncMicProcessor(track: MicTrack | undefined, settings: AudioSettings): Promise<void> {
  if (!track?.setProcessor) return;
  const rnnoise = settings.rnnoiseEnabled && !settings.stereoMusicMode;
  const cleaner = voiceCleanerOptions(settings);
  const current = track.getProcessor?.();
  if (!micNeedsProcessor(rnnoise)) {
    if (current && track.stopProcessor) await track.stopProcessor().catch(() => undefined);
    return;
  }
  const wanted = rnnoise ? MIC_PROCESSOR_NAMES.rnnoise : MIC_PROCESSOR_NAMES.gain;
  if (current?.name === wanted) {
    current.setCleanerOptions?.(cleaner);
    return;
  }
  await track.setProcessor(createMicProcessor({ rnnoise, cleaner })).catch(() => undefined);
}

export function VoiceStage({
  channel,
  compact,
  audioSettings = DEFAULT_AUDIO_SETTINGS,
  onExpand,
  onLeave,
  onRingAll,
  onlineUsers = EMPTY_PRESENCE,
  stickers,
}: VoiceStageProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const closeFooterPicker = useCallback(() => setPickerOpen(false), []);
  const [dockPickerOpen, setDockPickerOpen] = useState(false);
  const closeDockPicker = useCallback(() => setDockPickerOpen(false), []);
  const shownElsewhereRef = useRef<readonly string[]>(stickers?.shownElsewhere ?? []);
  shownElsewhereRef.current = stickers?.shownElsewhere ?? [];
  const cooldownSec = useCooldownSeconds(stickers?.cooldownUntil ?? 0);
  const avatarByIdentity = useMemo(
    () => new Map<string, string | null>(onlineUsers.map((u) => [`user-${u.userId}`, u.avatarUrl ?? null])),
    [onlineUsers],
  );
  const [ringSent, setRingSent] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const roomRef = useRef<Room | null>(null);
  const audioSettingsRef = useRef(audioSettings);
  audioSettingsRef.current = audioSettings;
  const [connState, setConnState] = useState<ConnectionState>(ConnectionState.Connecting);
  // Back to the call on its own after an unexpected drop or a sleep (A2).
  const reconnect = useVoiceReconnect();
  const reconnectRef = useRef(reconnect);
  reconnectRef.current = reconnect;
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [micWarning, setMicWarning] = useState<string | null>(null);
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [gainFailed, setGainFailed] = useState(false);
  const [nativeDevices, setNativeDevices] = useState<NativeAudioDevices>(NATIVE_DEVICES_OK);

  const [micEnabled, setMicEnabled] = useState(true);
  const [deafened, setDeafened] = useState(false);
  // What the user chose, restored after an automatic rejoin (a new session starts unmuted).
  const micEnabledRef = useRef(micEnabled);
  micEnabledRef.current = micEnabled;
  const deafenedRef = useRef(deafened);
  deafenedRef.current = deafened;
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  // Sound cues that follow visible state: sharing (A9/A10), call reconnection (E4/E5), errors (E3).
  const prevSharingRef = useRef(false);
  useEffect(() => {
    if (prevSharingRef.current === screenSharing) return;
    prevSharingRef.current = screenSharing;
    feedback(screenSharing ? 'shareStart' : 'shareStop');
  }, [screenSharing]);
  const prevConnRef = useRef(connState);
  useEffect(() => {
    const prev = prevConnRef.current;
    prevConnRef.current = connState;
    if (connState === ConnectionState.Reconnecting && prev === ConnectionState.Connected) feedback('disconnect');
    else if (connState === ConnectionState.Connected && prev === ConnectionState.Reconnecting) feedback('reconnect');
  }, [connState]);
  useEffect(() => {
    if (errorMsg) feedback('error');
  }, [errorMsg]);
  const [shareSettings, setShareSettings] = useState<ScreenShareSettings>(loadScreenShareSettings);
  const { quality: screenQuality, gameMode, systemAudio: shareSystemAudio } = shareSettings;
  const updateShareSettings = (next: ScreenShareSettings) => {
    setShareSettings(next);
    saveScreenShareSettings(next);
  };
  // Steam Deck / screens under 1080p: propose 720p (never overrides a saved choice).
  const shareSuggestion = useScreenShareSuggestion(screenQuality, hasSavedScreenShareSettings, (quality) =>
    setShareSettings((s) => ({ ...s, quality })),
  );

  const [participants, setParticipants] = useState<ParticipantCardModel[]>([]);
  const [videoTracks, setVideoTracks] = useState<TrackEntry[]>([]);
  const [audioTracks, setAudioTracks] = useState<TrackEntry[]>([]);
  const [remoteStreams, setRemoteStreams] = useState<RemoteStreamMeta[]>([]);
  const [speakerIds, setSpeakerIds] = useState<Set<string>>(new Set());
  // Connection quality per person (B4), only the bad ones: LiveKit sends every participant's.
  const [weakConnection, setWeakConnection] = useState<Record<string, 'poor' | 'lost'>>({});
  const updateSpeakerIds = useCallback((ids: string[]) => {
    const next = new Set(ids);
    setSpeakerIds((previous) =>
      previous.size === next.size && ids.every((id) => previous.has(id)) ? previous : next,
    );
  }, []);
  // Volumes are slider positions (1 = 100 %, up to 200 %) remembered per person in this browser.
  const listening = useListeningPrefs();
  const volumes = listening.participants;
  const micGainPosRef = useRef(listening.micGain);
  micGainPosRef.current = listening.micGain;
  const streamVolumes = listening.streams;
  const masterGain = sliderToGain(listening.voiceMaster);
  // Stream (screen share) audio: own volume per person (default −6 dB), its own general
  // volume and optional ducking — independent from the voices.
  const streamMasterGain = sliderToGain(listening.streamMaster);
  const streamDuck = useDuckFactor(listening.duckMedia);
  const streamGainFor = (identity: string) =>
    sliderToGain(listening.streams[identity] ?? DEFAULT_STREAM_VOLUME) * streamDuck;
  const [mutedUsers, setMutedUsers] = useState<Record<string, boolean>>({});
  const [mutedStreams, setMutedStreams] = useState<Record<string, boolean>>({});
  const [pinnedTrackKey, setPinnedTrackKey] = useState<string | null>(null);
  const [hiddenTrackKeys, setHiddenTrackKeys] = useState<Record<string, boolean>>({});
  const hiddenTrackKeysRef = useRef<Record<string, boolean>>({});
  hiddenTrackKeysRef.current = hiddenTrackKeys;
  // Desktop window shown and not minimized. The shell disables background throttling, so
  // `document.visibilityState` (and adaptiveStream) never see a minimized window: without
  // this, the preview of your own native share kept its simulcast layer alive (audit 2, T14).
  const windowVisible = useAppWindowVisible();
  // Dentro de la app Android (no cambia durante la sesión).
  const androidApp = isAndroidShell();
  const windowsBackground = isWindowsDesktop() && (!windowVisible || compact);
  const desktopWindowVisibleRef = useRef(windowVisible);
  desktopWindowVisibleRef.current = windowVisible;
  const windowsBackgroundRef = useRef(windowsBackground);
  windowsBackgroundRef.current = windowsBackground;
  const previousVisibilityRef = useRef({ windowVisible, windowsBackground });
  // Browser fallback uses autoSubscribe. Remember only the video subscriptions we paused.
  const pausedVideoRef = useRef(new Set<RemoteTrackPublication>());
  // Latest list sent with `setHiddenScreenShares` (resent after every native join, T7).
  const hiddenScreenIdentitiesRef = useRef<string[]>([]);
  // Native mode: audio + outgoing screen share run in discord2-native-client; the browser Room
  // only joins with a subscribe-only viewer token to render remote video.
  const [nativeMode, setNativeMode] = useState(false);
  const nativeModeRef = useRef(false);
  /** Cuándo se perdió el motor nativo a mitad de llamada (0 = no se perdió): el reintento le espera. */
  const engineLostAtRef = useRef(0);
  const [selfIdentity, setSelfIdentity] = useState<string | null>(null);
  // Roster reported by the native engine; used for cards when the WebView viewer room is
  // unavailable (e.g. WebKitGTK without WebRTC).
  const [nativeParticipants, setNativeParticipants] = useState<NativeParticipant[]>([]);
  const [viewerConnected, setViewerConnected] = useState(false);
  // What the current native broadcast was started with (for the local broadcast tile).
  const [activeShare, setActiveShare] = useState<{
    quality: ScreenShareQuality;
    systemAudio: boolean;
    applicationAudio: boolean;
    encoderNotice?: EncoderFallbackNotice | null;
  } | null>(null);
  const [nativePreviewUrl, setNativePreviewUrl] = useState<string | null>(null);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [captureSources, setCaptureSources] = useState<NativeCaptureSource[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [startingNativeShare, setStartingNativeShare] = useState(false);
  const [stoppingNativeShare, setStoppingNativeShare] = useState(false);

  const syncRoomSnapshot = useCallback((room: Room) => {
    const native = nativeModeRef.current;
    // In native mode the local browser participant is the hidden viewer; "you" are the
    // native participant (same identity without the `-viewer` suffix).
    const selfNativeId = native ? stripViewerSuffix(room.localParticipant.identity) : null;
    setSelfIdentity(selfNativeId);
    const remotes = Array.from(room.remoteParticipants.values()).filter(
      (rp) => !isViewerParticipant(rp),
    );
    const allParticipants: Participant[] = native
      ? [
          ...remotes.filter((rp) => rp.identity === selfNativeId),
          ...remotes.filter((rp) => rp.identity !== selfNativeId),
        ]
      : [room.localParticipant, ...remotes];
    const roster = participantSnapshot(allParticipants);
    setParticipants((previous) => reuseSnapshotRows(previous, roster, (p) => p.identity));

    const nextVideos: TrackEntry[] = [];
    const nextAudios: TrackEntry[] = [];
    const nextRemoteStreams: RemoteStreamMeta[] = [];
    const currentRemoteVideos = new Set<RemoteTrackPublication>();
    const background = windowsBackgroundRef.current;

    const trackKey = (p: Participant, pub: TrackPublication) =>
      `${p.identity}-${pub.trackSid || pub.source}`;
    // Whether the user closed this participant's screen share (its stream audio follows, T7).
    const screenHidden = (p: Participant) =>
      Array.from(p.trackPublications.values()).some(
        (pub) =>
          pub.kind === Track.Kind.Video &&
          pub.source === Track.Source.ScreenShare &&
          Boolean(hiddenTrackKeysRef.current[trackKey(p, pub)]),
      );
    const isDesired = (remotePub: RemoteTrackPublication) =>
      typeof remotePub.isDesired === 'boolean' ? remotePub.isDesired : remotePub.isSubscribed;

    const collectFrom = (p: Participant, isLocal: boolean) => {
      p.trackPublications.forEach((pub) => {
        const key = trackKey(p, pub);
        if (!native && !p.isLocal && pub.source === Track.Source.ScreenShareAudio) {
          // Browser mode: like Discord, a stream's audio plays only while you watch it (T7).
          // (In native mode the engine applies the same rule from `setHiddenScreenShares`.)
          const remotePub = pub as RemoteTrackPublication;
          const want = !screenHidden(p);
          if (isDesired(remotePub) !== want && typeof remotePub.setSubscribed === 'function') {
            remotePub.setSubscribed(want);
          }
        }
        if (native && !p.isLocal) {
          const remotePub = pub as RemoteTrackPublication;
          if (pub.kind === Track.Kind.Audio) {
            // Remote audio is played by the native engine; never download it in the WebView.
            if (remotePub.isSubscribed && typeof remotePub.setSubscribed === 'function') {
              remotePub.setSubscribed(false);
            }
            return;
          }
          if (isLocal && pub.kind === Track.Kind.Video && pub.source === Track.Source.ScreenShare) {
            // Our own native broadcast, received back only as a local preview: only while the
            // window can show it (T14), so with nobody else watching dynacast pauses every
            // layer and the capture rests (T2).
            const want = desktopWindowVisibleRef.current && !background;
            if (isDesired(remotePub) !== want && typeof remotePub.setSubscribed === 'function') {
              remotePub.setSubscribed(want);
            }
          } else if (pub.kind === Track.Kind.Video) {
            // The viewer joins with `autoSubscribe: false` so it never pulls audio;
            // subscribe explicitly to video tracks unless the user closed this stream.
            const want = !background && !hiddenTrackKeysRef.current[key];
            if (isDesired(remotePub) !== want && typeof remotePub.setSubscribed === 'function') {
              remotePub.setSubscribed(want);
            }
          }
        }
        if (!native && !p.isLocal && pub.kind === Track.Kind.Video) {
          const remotePub = pub as RemoteTrackPublication;
          currentRemoteVideos.add(remotePub);
          const paused = pausedVideoRef.current;
          if (typeof remotePub.setSubscribed === 'function') {
            if (background && isDesired(remotePub) && !hiddenTrackKeysRef.current[key]) {
              paused.add(remotePub);
              remotePub.setSubscribed(false);
            } else if (!background && paused.delete(remotePub) && !hiddenTrackKeysRef.current[key]) {
              if (!isDesired(remotePub)) remotePub.setSubscribed(true);
            }
          }
        }
        if (
          native &&
          isLocal &&
          pub.kind === Track.Kind.Video &&
          pub.source === Track.Source.ScreenShare
        ) {
          // Our own native broadcast, received back only as a local preview: ask the SFU for
          // the native engine's low simulcast layer instead of the full-bitrate stream.
          const remotePub = pub as RemoteTrackPublication;
          if (isDesired(remotePub) && typeof remotePub.setVideoQuality === 'function') {
            remotePub.setVideoQuality(VideoQuality.LOW);
          }
        }
        if (!isLocal && pub.kind === Track.Kind.Video && !pub.isMuted) {
          const remotePub = pub as RemoteTrackPublication;
          nextRemoteStreams.push({
            key,
            participantIdentity: p.identity,
            participantName: p.name || p.identity,
            source: pub.source,
            isSubscribed: remotePub.isSubscribed !== false,
            pub: remotePub,
          });
        }
        const track = pub.track;
        if (!track || pub.isMuted) return;
        const entry: TrackEntry = {
          key,
          participantIdentity: p.identity,
          participantName: p.name || p.identity,
          isLocal,
          source: pub.source,
          track,
        };
        if (pub.kind === Track.Kind.Video) {
          if (!background || (isLocal && !native)) nextVideos.push(entry);
        } else if (pub.kind === Track.Kind.Audio && !isLocal) {
          nextAudios.push(entry);
        }
      });
    };

    if (!native) {
      collectFrom(room.localParticipant, true);
    }
    remotes.forEach((rp) => collectFrom(rp, rp.identity === selfNativeId));
    for (const pub of pausedVideoRef.current) {
      if (!currentRemoteVideos.has(pub)) pausedVideoRef.current.delete(pub);
    }

    setVideoTracks((previous) => reuseSnapshotRows(previous, nextVideos, (t) => t.key));
    setAudioTracks((previous) => reuseSnapshotRows(previous, nextAudios, (t) => t.key));
    setRemoteStreams((previous) => reuseSnapshotRows(previous, nextRemoteStreams, (t) => t.key));
    if (!native) {
      setMicEnabled(room.localParticipant.isMicrophoneEnabled);
      setCameraEnabled(room.localParticipant.isCameraEnabled);
      setScreenSharing(room.localParticipant.isScreenShareEnabled);
    }
  }, []);

  useEffect(() => {
    const { session, suspended } = reconnectRef.current;
    if (suspended) {
      // Asleep: the previous session was left by the cleanup; nothing to join until waking.
      updateSpeakerIds([]);
      setConnState(ConnectionState.Disconnected);
      return;
    }
    // A rejoin after a drop keeps quiet (no join/leave cues) and keeps mute and deafen as they were.
    const isRetry = reconnectRef.current.retrying;
    const retryState = (state: ConnectionState) =>
      isRetry && state === ConnectionState.Connecting ? ConnectionState.Reconnecting : state;
    let cancelled = false;
    let nativeJoined = false;
    // Last engine state: a drop right after «reconnecting» is the network; without it, it is a kick
    // (same account joined elsewhere, removed), which must not be retried.
    let nativeLastState = '';
    let unsubscribeBridge: (() => void) | null = null;
    setWeakConnection({});
    const room = new Room(createVoiceRoomOptions(audioSettingsRef.current));
    roomRef.current = room;

    const isSelfNative = (identity: string) =>
      nativeModeRef.current && identity === stripViewerSuffix(room.localParticipant.identity);
    const shouldIgnorePeer = (p?: Participant) =>
      !p || isViewerParticipant(p) || isSelfNative(p.identity);
    // Native mode: join/leave cues normally come from the browser viewer room. While it is
    // not connected (failed, reconnecting, or not up yet) the native roster plays them instead.
    let viewerLive = false;
    let nativeRoster: Set<string> | null = null;
    const cueNativeRoster = (list: NativeParticipant[]) => {
      const next = new Set(list.filter((p) => !p.is_local).map((p) => p.identity));
      if (nativeRoster && !viewerLive) {
        if ([...next].some((id) => !nativeRoster!.has(id))) playVoiceCue('peerJoin');
        else if ([...nativeRoster].some((id) => !next.has(id))) playVoiceCue('peerLeave');
      }
      nativeRoster = next;
    };

    // Kicked, room closed or connection lost: the engine already released the mic and
    // any capture; reset what this UI shows for them so a re-join starts clean.
    const resetNativeSession = (retry = false) => {
      nativeJoined = false;
      setScreenSharing(false);
      setActiveShare(null);
      setNativePreviewUrl(null);
      setSourcePickerOpen(false);
      setNativeParticipants([]);
      updateSpeakerIds([]);
      if (retry) {
        setConnState(ConnectionState.Reconnecting);
        reconnectRef.current.dropped();
      } else {
        setConnState(ConnectionState.Disconnected);
        diag('voz', 'native_session_ended', { previous: nativeLastState }, 'warn');
        setErrorMsg('El cliente nativo se desconectó de la sala de voz.');
      }
    };

    // A full engine status: the `get_status` reply after joining, or `status_resync`, which
    // the engine sends when this UI fell behind and lost events (then it is the fresher state).
    const applyNativeStatus = (status: NativeStatus, resync: boolean) => {
      if (resync && nativeJoined && status.connected === false) {
        resetNativeSession();
        return;
      }
      if (typeof status.mic_muted === 'boolean') setMicEnabled(!status.mic_muted);
      if (typeof status.deafened === 'boolean') setDeafened(status.deafened);
      setNativeDevices((prev) => applyNativeDeviceStatus(prev, status));
      if (typeof status.screen_sharing === 'boolean') {
        setScreenSharing(status.screen_sharing);
        if (resync && !status.screen_sharing) {
          setActiveShare(null);
          setNativePreviewUrl(null);
        }
      }
      if (Array.isArray(status.participants)) {
        const roster = parseNativeParticipants(status.participants);
        if (resync) {
          cueNativeRoster(roster);
          setNativeParticipants((prev) => reuseSnapshotRows(prev, roster, (p) => p.identity));
        } else {
          if (nativeRoster === null) cueNativeRoster(roster);
          // Events may already have delivered a fresher roster.
          setNativeParticipants((prev) => (prev.length > 0 ? prev : roster));
        }
      }
    };

    const handleBridgeEvent = (ev: NativeBridgeEvent) => {
      if (cancelled) return;
      const data = ev.data ?? {};
      logNativeEvent(ev.event, data as Record<string, unknown>);
      switch (ev.event) {
        case 'audio_device_changed':
          // No microphone (or speaker) never drops the call: the engine joins listen-only,
          // keeps retrying and reports `reopened` once a device appears.
          setNativeDevices((prev) => applyNativeDeviceEvent(prev, data));
          break;
        case 'mic_muted_changed':
          if (typeof data.muted === 'boolean') setMicEnabled(!data.muted);
          break;
        case 'deafened_changed':
          if (typeof data.deafened === 'boolean') setDeafened(data.deafened);
          break;
        case 'screen_share_state_changed':
          if (typeof data.active === 'boolean') {
            setScreenSharing(data.active);
            if (!data.active) {
              setActiveShare(null);
              setNativePreviewUrl(null);
            }
          }
          break;
        case 'screen_preview_frame':
          if (!windowsBackgroundRef.current && typeof data.data_url === 'string' && data.data_url) {
            setNativePreviewUrl(data.data_url);
          }
          break;
        case 'participants_changed': {
          const list = parseNativeParticipants(data.participants);
          cueNativeRoster(list);
          setNativeParticipants((previous) => reuseSnapshotRows(previous, list, (p) => p.identity));
          break;
        }
        case 'active_speakers_changed': {
          const ids = Array.isArray(data.speaker_ids) ? data.speaker_ids.map(String) : [];
          updateSpeakerIds(ids.filter((id) => !id.endsWith('-viewer')));
          break;
        }
        case 'connection_state_changed': {
          if (!nativeJoined) break;
          const state = String(data.state ?? '').toLowerCase();
          const previous = nativeLastState;
          nativeLastState = state;
          if (state.includes('disconnect') || state.includes('fail')) {
            resetNativeSession(previous === 'reconnecting');
          } else if (state === 'reconnecting') {
            // LiveKit retries on its own; same notice and cue as the browser room.
            setConnState(ConnectionState.Reconnecting);
          } else if (state === 'connected') {
            setConnState(ConnectionState.Connected);
          }
          break;
        }
        case 'status_resync':
          applyNativeStatus(data as unknown as NativeStatus, true);
          break;
        case 'screen_share_encoder_fallback': {
          const notice = encoderFallbackNotice(data);
          setActiveShare((prev) => (prev ? { ...prev, encoderNotice: notice } : prev));
          break;
        }
        case 'application_audio_unavailable':
          setActiveShare((prev) => (prev ? { ...prev, systemAudio: false } : prev));
          setErrorMsg('No se pudo compartir el audio de la aplicación. La transmisión sigue con solo video.');
          break;
        case 'error':
          if (typeof data.message === 'string' && /system audio/i.test(data.message)) {
            // Screen share continues video-only.
            setActiveShare((prev) => (prev ? { ...prev, systemAudio: false } : prev));
          }
          if (typeof data.message === 'string' && /screen capture ended/i.test(data.message)) {
            // The engine stopped the share itself (screen_share_state_changed follows).
            setErrorMsg('Se dejó de compartir: la ventana o pantalla compartida ya no está disponible.');
            break;
          }
          setErrorMsg(
            typeof data.message === 'string' && data.message
              ? `Cliente nativo: ${data.message}`
              : 'Error en el cliente nativo.',
          );
          break;
        case 'bridge_disconnected':
          // The engine died; the shell restarts it, so join again once it is back (the retry waits for it).
          engineLostAtRef.current = Date.now();
          nativeJoined = false;
          setNativeParticipants([]);
          updateSpeakerIds([]);
          setNativePreviewUrl(null);
          setConnState(ConnectionState.Reconnecting);
          void room.disconnect();
          reconnectRef.current.dropped();
          break;
        default:
          break;
      }
    };

    const handleRefresh = () => {
      if (!cancelled) syncRoomSnapshot(room);
    };

    room
      .on(RoomEvent.ConnectionStateChanged, (state) => {
        if (cancelled) return;
        diag('voz', 'room_state', { state, viewer: nativeModeRef.current });
        setConnState(retryState(state));
      })
      .on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
        if (!cancelled && !shouldIgnorePeer(p)) playVoiceCue('peerJoin');
        handleRefresh();
      })
      .on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        if (!cancelled && !shouldIgnorePeer(p)) playVoiceCue('peerLeave');
        handleRefresh();
      })
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, _p: RemoteParticipant) => {
        applyScreenShareJitterBuffer(pub.source, track.receiver);
        handleRefresh();
      })
      .on(RoomEvent.TrackUnsubscribed, handleRefresh)
      .on(RoomEvent.TrackPublished, (pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (!cancelled && pub.source === Track.Source.ScreenShare && !shouldIgnorePeer(p)) feedback('peerShare');
        handleRefresh();
      })
      .on(RoomEvent.TrackUnpublished, handleRefresh)
      .on(RoomEvent.TrackMuted, handleRefresh)
      .on(RoomEvent.TrackUnmuted, handleRefresh)
      .on(RoomEvent.LocalTrackPublished, (_pub: LocalTrackPublication) => handleRefresh())
      .on(RoomEvent.LocalTrackUnpublished, handleRefresh)
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        // The viewer room can report a different speaker list. In native mode,
        // only the engine's active_speakers_changed events drive the indicator.
        if (!cancelled && !nativeModeRef.current) {
          updateSpeakerIds(speakers.filter((s) => !isViewerParticipant(s)).map((s) => s.identity));
        }
      })
      .on(RoomEvent.ConnectionQualityChanged, (quality: ConnectionQuality, p: Participant) => {
        // The hidden viewer of native mode shares your network; the native participant reports it.
        if (cancelled || isViewerParticipant(p)) return;
        const identity = p.identity;
        if (p === room.localParticipant) diag('voz', 'local_quality', { quality: String(quality) }, quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost ? 'warn' : 'info');
        const weak = quality === ConnectionQuality.Poor ? 'poor' : quality === ConnectionQuality.Lost ? 'lost' : undefined;
        setWeakConnection((prev) => {
          if (prev[identity] === weak) return prev;
          const next = { ...prev };
          if (weak) next[identity] = weak;
          else delete next[identity];
          return next;
        });
      })
      .on(RoomEvent.Reconnected, handleRefresh)
      // The server renames participants when someone changes their display name.
      .on(RoomEvent.ParticipantNameChanged, handleRefresh)
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        viewerLive = false;
        if (cancelled) return;
        diag(
          'voz',
          'room_disconnected',
          {
            reason: reason === undefined ? 'desconocido' : (DisconnectReason[reason] ?? String(reason)),
            viewer: nativeModeRef.current,
            autoReconnect: shouldAutoReconnect(reason),
          },
          'warn',
        );
        setViewerConnected(false);
        // In native mode the voice session lives in the native engine; only the
        // viewer room dropped.
        if (!nativeModeRef.current) {
          updateSpeakerIds([]);
          if (shouldAutoReconnect(reason)) {
            setConnState(ConnectionState.Reconnecting);
            reconnectRef.current.dropped();
          } else {
            setConnState(ConnectionState.Disconnected);
          }
        }
      });

    const joinStartedAt = Date.now();
    let stopCallStats: (() => void) | null = null;
    (async () => {
      try {
        setErrorMsg(null);
        setMicWarning(null);
        setSettingsFailed(false);
        setGainFailed(false);
        setNativeDevices(NATIVE_DEVICES_OK);
        updateSpeakerIds([]);
        setConnState(retryState(ConnectionState.Connecting));
        diag('voz', 'join_start', { retry: isRetry });

        let bridgeAvailable = await nativeBridge.connect();
        if (cancelled) return;
        if (!bridgeAvailable && engineLostRecently(engineLostAtRef.current, Date.now())) {
          // The engine fell mid-call and the shell is restarting it: give it time instead of going on in the
          // browser (that loses the shared screen and changes how the microphone is processed).
          const waited = await waitForNativeEngine(() => nativeBridge.connect(), { isCancelled: () => cancelled });
          if (cancelled) return;
          diag('voz', 'native_wait', { ok: waited.ok, ms: waited.ms }, waited.ok ? 'info' : 'warn');
          bridgeAvailable = waited.ok;
          if (!waited.ok) setMicWarning(NATIVE_ENGINE_LOST_MESSAGE);
        }
        if (bridgeAvailable) {
          const engineStatus = await nativeBridge.getStatus().catch(() => null);
          if (cancelled) return;
          const compatibility = nativeProtocolCompatibility(engineStatus);
          if (compatibility === 'outdated') {
            // Too old for this UI: keep the voice in the browser room instead.
            bridgeAvailable = false;
            setMicWarning(NATIVE_ENGINE_OUTDATED_MESSAGE);
            diag('voz', 'native_outdated', { protocol: String(engineStatus?.protocol ?? '') }, 'warn');
          } else if (compatibility === 'newer') {
            console.info('El motor nativo usa un protocolo más nuevo que esta interfaz', engineStatus?.protocol);
          }
        }

        let browserToken: string;
        let serverUrl: string;
        if (bridgeAvailable) {
          const res = await api.getLiveKitToken(channel.id, true);
          if (cancelled) return;
          serverUrl = resolveLiveKitServerUrl(res.url);
          browserToken = res.token;
          if (res.viewerToken) {
            nativeModeRef.current = true;
            setNativeMode(true);
            unsubscribeBridge = nativeBridge.onEvent(handleBridgeEvent);
            // The engine publishes the microphone inside join_room: hand it the saved device,
            // filters and input gain first so the right mic goes out from the first packet.
            try {
              await nativeBridge.setAudioSettings(toNativeAudioSettings(audioSettingsRef.current));
              if (cancelled) return;
              await nativeBridge.setInputGain(sliderToGain(micGainPosRef.current));
            } catch (err) {
              console.error('Error al configurar el micrófono antes de entrar', err);
              throw new Error('No se pudo configurar el micrófono. Revisa Ajustes › Audio y vuelve a entrar en la sala.');
            }
            if (cancelled) return;
            try {
              await nativeBridge.joinRoom(serverUrl, res.token);
            } catch (joinErr) {
              const msg = joinErr instanceof Error ? joinErr.message : String(joinErr);
              if (!/already connected/i.test(msg)) throw joinErr;
              await nativeBridge.leaveRoom().catch(() => undefined);
              if (cancelled) return;
              await nativeBridge.joinRoom(serverUrl, res.token);
            }
            nativeJoined = true;
            nativeLastState = 'connected';
            diag('voz', 'joined', { mode: 'nativo', retry: isRetry, ms: Date.now() - joinStartedAt });
            engineLostAtRef.current = 0;
            if (cancelled) return;
            if (isRetry) {
              // A fresh engine session starts unmuted: put back what the user had.
              if (deafenedRef.current) await nativeBridge.setDeafened(true).catch(() => undefined);
              if (!micEnabledRef.current) await nativeBridge.setMicMuted(true).catch(() => undefined);
              if (cancelled) return;
            }
            // The engine may have restarted since the last list (T7).
            void nativeBridge
              .setHiddenScreenShares(hiddenScreenIdentitiesRef.current)
              .catch(() => undefined);

            setConnState(ConnectionState.Connected);
            reconnectRef.current.connected();
            if (!isRetry) playVoiceCue('join');
            void nativeBridge
              .getStatus()
              .then((status) => {
                if (cancelled || !status) return;
                applyNativeStatus(status, false);
              })
              .catch(() => undefined);

            try {
              await room.connect(serverUrl, res.viewerToken, { autoSubscribe: false });
              if (cancelled) {
                await room.disconnect();
                return;
              }
              viewerLive = true;
              setViewerConnected(true);
              syncRoomSnapshot(room);
              // Lo que llega a quien mira las pantallas compartidas (la voz la mide el motor nativo).
              stopCallStats = startCallStats(room, { watchOnly: true });
            } catch (viewerErr) {
              diag('voz', 'viewer_failed', errorFields(viewerErr), 'warn');
              if (!cancelled) {
                setMicWarning(
                  'Modo solo-audio/emisión nativo: el WebView no soporta WebRTC para ver pantallas remotas.',
                );
              }
            }
            return;
          }
          // Backend without viewer support: keep the regular browser flow.
        } else {
          const res = await api.getLiveKitToken(channel.id);
          if (cancelled) return;
          serverUrl = resolveLiveKitServerUrl(res.url);
          browserToken = res.token;
        }

        await room.connect(serverUrl, browserToken);
        if (cancelled) {
          await room.disconnect();
          return;
        }
        diag('voz', 'joined', { mode: 'navegador', retry: isRetry, ms: Date.now() - joinStartedAt });
        stopCallStats = startCallStats(room, {
          micInfo: () => {
            const a = audioSettingsRef.current;
            return { stereo: a.stereoMusicMode, aiCleaner: a.rnnoiseEnabled && !a.stereoMusicMode, nsWanted: browserNoiseSuppression(a) };
          },
        });
        reconnectRef.current.connected();
        if (!isRetry) playVoiceCue('join');

        try {
          // A rejoin keeps the microphone off if the user had muted it (or deafened).
          const micOn = !isRetry || (micEnabledRef.current && !deafenedRef.current);
          await room.localParticipant.setMicrophoneEnabled(micOn);
          if (!micOn) {
            syncRoomSnapshot(room);
            return;
          }
          refreshCallService();
          const micPub = room.localParticipant.getTrackPublication?.(Track.Source.Microphone);
          await syncMicProcessor(micPub?.track as MicTrack | undefined, audioSettingsRef.current);
        } catch (micErr) {
          // No microphone or no permission: stay in the room listen-only (never «Sin señal»).
          diag('audio', 'mic_start_failed', errorFields(micErr), 'warn');
          setMicEnabled(false);
          setMicWarning(micStartFailureMessage(micErr));
        }

        syncRoomSnapshot(room);
      } catch (err) {
        if (!cancelled) {
          diag('voz', 'join_failed', { ...errorFields(err), retry: isRetry, ms: Date.now() - joinStartedAt }, isRetry ? 'warn' : 'error');
        }
        if (!cancelled && isRetry) {
          // Still no network or server: wait a bit longer and try again.
          setConnState(ConnectionState.Reconnecting);
          reconnectRef.current.dropped();
        } else if (!cancelled) {
          setConnState(ConnectionState.Disconnected);
          setErrorMsg(
            err instanceof Error
              ? err.message
              : typeof err === 'string' && err
                ? err
                : 'Error al conectar con la sala de voz',
          );
        }
      }
    })();

    return () => {
      cancelled = true;
      stopCallStats?.();
      diag('voz', 'leave', { native: nativeModeRef.current, secs: Math.round((Date.now() - joinStartedAt) / 1000) });
      roomRef.current = null;
      pausedVideoRef.current.clear();
      // Torn down for a rejoin or a sleep (not hanging up or switching channel): no cue.
      const forRejoin =
        reconnectRef.current.session !== session || reconnectRef.current.suspended !== suspended;
      if (!forRejoin) playVoiceCue('leave');
      unsubscribeBridge?.();
      if (nativeModeRef.current) {
        nativeModeRef.current = false;
        setNativePreviewUrl(null);
        void nativeBridge.leaveRoom().catch(() => undefined);
      }
      void room.disconnect();
    };
  }, [channel.id, syncRoomSnapshot, updateSpeakerIds, reconnect.session, reconnect.suspended]);

  // Browser playback: output device of the shared Web Audio bus (general volumes are folded
  // into each voice / stream gain, so voices and streams stay independent).
  useEffect(() => {
    if (!nativeMode) voicePlayback.setOutputDevice(audioSettings.outputDeviceId);
  }, [nativeMode, audioSettings.outputDeviceId]);

  // Native engine: master volume, leveling and the remembered per-person volume and local mute.
  // The mixer keeps them across a person's track changes; they are re-sent when the roster
  // changes anyway (engine restarted, first track of someone new).
  const nativeVolumeRoster = useMemo(
    () =>
      nativeMode
        ? Array.from(
            new Set([
              ...participants.filter((p) => !p.isLocal).map((p) => p.identity),
              ...nativeParticipants.filter((p) => !p.is_local).map((p) => p.identity),
            ]),
          )
            .filter((id) => id !== selfIdentity)
            .sort()
            .join('\n')
        : '',
    [nativeMode, participants, nativeParticipants, selfIdentity],
  );
  useEffect(() => {
    if (!nativeMode || connState !== ConnectionState.Connected) return;
    void nativeBridge.setVoiceVolume(masterGain).catch(() => undefined);
  }, [nativeMode, connState, masterGain]);
  const micGain = sliderToGain(listening.micGain);
  useEffect(() => {
    if (!nativeMode || connState !== ConnectionState.Connected) return;
    let current = true;
    void nativeBridge.setInputGain(micGain).then(
      () => { if (current) setGainFailed(false); },
      () => { if (current) setGainFailed(true); },
    );
    return () => { current = false; };
  }, [nativeMode, connState, micGain]);

  // Microphone level for the meter in Settings / the mixer: native engine or the published
  // (processed) browser track.
  useEffect(() => {
    const room = roomRef.current;
    if (!room || connState !== ConnectionState.Connected) return;
    if (nativeMode) {
      setMicLevelSource(() => nativeBridge.getInputLevel());
      return () => setMicLevelSource(null);
    }
    const { source, dispose } = createTrackLevelSource(
      () =>
        (room.localParticipant.getTrackPublication?.(Track.Source.Microphone)?.track as
          | { mediaStreamTrack?: MediaStreamTrack; isMuted?: boolean }
          | undefined)?.mediaStreamTrack,
    );
    setMicLevelSource(source);
    return () => {
      setMicLevelSource(null);
      dispose();
    };
  }, [nativeMode, connState]);
  useEffect(() => {
    if (!nativeMode || connState !== ConnectionState.Connected) return;
    void nativeBridge.setVoiceLeveling(listening.levelVoices).catch(() => undefined);
  }, [nativeMode, connState, listening.levelVoices]);
  const volumesRef = useRef(volumes);
  const mutedUsersRef = useRef(mutedUsers);
  const mutedStreamsRef = useRef(mutedStreams);
  useLayoutEffect(() => {
    volumesRef.current = volumes;
    mutedUsersRef.current = mutedUsers;
    mutedStreamsRef.current = mutedStreams;
  }, [volumes, mutedUsers, mutedStreams]);
  useEffect(() => {
    if (!nativeMode || connState !== ConnectionState.Connected || !nativeVolumeRoster) return;
    for (const identity of nativeVolumeRoster.split('\n')) {
      const pos = volumesRef.current[identity];
      if (pos !== undefined) {
        void nativeBridge.setParticipantVolume(identity, sliderToGain(pos)).catch(() => undefined);
      }
      if (mutedUsersRef.current[identity]) {
        void nativeBridge.setParticipantMuted(identity, true).catch(() => undefined);
      }
    }
  }, [nativeMode, connState, nativeVolumeRoster]);

  // Native engine: stream audio volume per person (separate from the voice; mute = 0).
  const streamGainKey = nativeVolumeRoster
    ? nativeVolumeRoster
        .split('\n')
        .map((id) => `${id}=${mutedStreams[id] ? 0 : (streamGainFor(id) * streamMasterGain).toFixed(4)}`)
        .join('\n')
    : '';
  useEffect(() => {
    if (!nativeMode || connState !== ConnectionState.Connected || !streamGainKey) return;
    // The key only decides *when* to resend; values come from this render.
    for (const identity of nativeVolumeRoster.split('\n')) {
      const gain = mutedStreams[identity] ? 0 : streamGainFor(identity) * streamMasterGain;
      void nativeBridge.setStreamVolume(identity, gain).catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeMode, connState, streamGainKey]);

  // Playlist ducking: is someone other than me talking?
  useEffect(() => {
    const room = roomRef.current;
    const ownIds = new Set<string>();
    if (selfIdentity) ownIds.add(selfIdentity);
    if (room?.localParticipant?.identity) {
      ownIds.add(room.localParticipant.identity);
      ownIds.add(stripViewerSuffix(room.localParticipant.identity));
    }
    setRemoteSpeaking(Array.from(speakerIds).some((id) => !ownIds.has(id)));
  }, [speakerIds, selfIdentity]);
  useEffect(() => () => setRemoteSpeaking(false), []);

  // Web mic processor (RNNoise and/or input gain): only re-evaluated when it must be added,
  // swapped or removed; the gain itself follows the slider live inside the processor.
  const micProcessorOn = micNeedsProcessor(false, micGain);

  // Apply live audio settings changes (mic, output device, filters, RNNoise) while in call
  useEffect(() => {
    const room = roomRef.current;
    if (!room || connState !== ConnectionState.Connected) return;

    if (nativeMode) {
      let current = true;
      void nativeBridge.setAudioSettings(toNativeAudioSettings(audioSettings)).then(
        () => { if (current) setSettingsFailed(false); },
        () => { if (current) setSettingsFailed(true); },
      );
      return () => { current = false; };
    }

    void (async () => {
      if (audioSettings.inputDeviceId) {
        await room.switchActiveDevice('audioinput', audioSettings.inputDeviceId).catch(() => undefined);
      }
      if (audioSettings.outputDeviceId) {
        await room.switchActiveDevice('audiooutput', audioSettings.outputDeviceId).catch(() => undefined);
      }
      const micPub = room.localParticipant.getTrackPublication?.(Track.Source.Microphone);
      const localTrack = micPub?.track as
        | {
            restartTrack?: (opts: Record<string, unknown>) => Promise<void>;
            setProcessor?: (p: unknown) => Promise<void>;
            stopProcessor?: () => Promise<void>;
            getProcessor?: () => unknown;
          }
        | undefined;
      if (localTrack?.restartTrack) {
        await localTrack
          .restartTrack({
            ...(audioSettings.inputDeviceId ? { deviceId: audioSettings.inputDeviceId } : {}),
            echoCancellation: audioSettings.echoCancellation,
            noiseSuppression: browserNoiseSuppression(audioSettings),
            autoGainControl: audioSettings.autoGainControl,
            channelCount: audioSettings.stereoMusicMode ? 2 : 1,
            sampleRate: 48000,
          })
          .catch(() => undefined);
      }
      await syncMicProcessor(localTrack as MicTrack | undefined, audioSettings);
    })();
  }, [audioSettings, connState, nativeMode, micProcessorOn]);

  const toggleMic = async () => {
    if (nativeModeRef.current) {
      const next = !micEnabled;
      try {
        await nativeBridge.setMicMuted(!next);
        setMicEnabled(next);
        playVoiceCue(next ? 'unmute' : 'mute');
        if (next && deafened) {
          setDeafened(false);
          await nativeBridge.setDeafened(false).catch(() => undefined);
        }
        setMicWarning(null);
      } catch {
        setMicWarning('El cliente nativo no pudo cambiar el estado del micrófono.');
      }
      return;
    }
    const room = roomRef.current;
    if (!room) return;
    try {
      const next = !micEnabled;
      await room.localParticipant.setMicrophoneEnabled(next);
      if (next) {
        refreshCallService();
        // The first track may be created here (a rejoin while muted): give it the cleaner too.
        const micPub = room.localParticipant.getTrackPublication?.(Track.Source.Microphone);
        await syncMicProcessor(micPub?.track as MicTrack | undefined, audioSettingsRef.current);
      }
      playVoiceCue(next ? 'unmute' : 'mute');
      if (next && deafened) {
        setDeafened(false);
      }
      setMicWarning(null);
      syncRoomSnapshot(room);
    } catch (micErr) {
      setMicWarning(micStartFailureMessage(micErr));
    }
  };

  const toggleDeafen = async () => {
    const room = roomRef.current;
    const nextDeafened = !deafened;
    setDeafened(nextDeafened);
    playVoiceCue(nextDeafened ? 'deafen' : 'undeafen');
    if (nativeModeRef.current) {
      try {
        await nativeBridge.setDeafened(nextDeafened);
        if (nextDeafened && micEnabled) {
          await nativeBridge.setMicMuted(true);
          setMicEnabled(false);
        }
      } catch {
        setMicWarning('El cliente nativo no pudo cambiar el ensordecido.');
      }
      return;
    }
    if (room && nextDeafened && micEnabled) {
      await room.localParticipant.setMicrophoneEnabled(false).catch(() => undefined);
      syncRoomSnapshot(room);
    }
  };

  // App Android: servicio de llamada (la voz sigue con la pantalla apagada) y foco de audio. Si una llamada de
  // teléfono u otra app se lleva el audio, se ensordece la sala; al volver se restaura como estaba.
  const focusMutedRef = useRef<{ micWasOn: boolean } | null>(null);
  const refreshCallService = useAndroidCallService({
    channelName: channel.name,
    onHangup: onLeave,
    onToggleMute: () => void toggleMic(),
    onFocusLost: () => {
      if (focusMutedRef.current || deafened) return;
      focusMutedRef.current = { micWasOn: micEnabled };
      void toggleDeafen();
    },
    onFocusRegained: () => {
      const muted = focusMutedRef.current;
      focusMutedRef.current = null;
      if (!muted || !deafened) return;
      void toggleDeafen().then(() => (muted.micWasOn ? toggleMic() : undefined));
    },
  });

  // «Estás hablando con el micro silenciado» (A5): reads the level only while muted. Not on Android,
  // where a second capture next to the call's could take the microphone from it.
  const othersTalking = [...speakerIds].some((id) => id !== selfIdentity && id !== roomRef.current?.localParticipant.identity);
  const talkingWhileMuted = useMutedSpeechWarning(
    connState === ConnectionState.Connected && !micEnabled && !deafened && (nativeMode || !androidApp),
    () =>
      nativeModeRef.current
        ? { read: () => nativeBridge.getInputLevel() }
        : createMutedMicReader(audioSettingsRef.current.inputDeviceId || undefined),
    othersTalking,
  );

  // App Android: the call notification shows «Silenciar» or «Activar micro» as the web has it (A7), and the
  // output can be switched between speaker, earpiece, wired and Bluetooth (A6).
  useEffect(() => {
    if (androidApp) setAndroidCallMuted(!micEnabled);
  }, [androidApp, micEnabled]);
  const audioRoutes = useAndroidAudioRoutes(androidApp && connState === ConnectionState.Connected);

  // Desktop: global mute / deafen shortcuts while connected (B5; set in Ajustes › Audio).
  const voiceTogglesRef = useRef({ toggleMic, toggleDeafen });
  voiceTogglesRef.current = { toggleMic, toggleDeafen };
  const callLive = connState === ConnectionState.Connected;
  useEffect(() => {
    if (!callLive || !hasDesktopVoiceHotkeys()) return;
    const apply = () => void setDesktopVoiceHotkeys(loadVoiceHotkeys());
    apply();
    const offChange = subscribeVoiceHotkeys(apply);
    const offKey = onDesktopVoiceHotkey((name) => {
      void (name === 'mute' ? voiceTogglesRef.current.toggleMic() : voiceTogglesRef.current.toggleDeafen());
    });
    return () => {
      offChange();
      offKey();
      void setDesktopVoiceHotkeys(null);
    };
  }, [callLive]);

  // «Reportar problema»: las categorías elegidas y lo último que se midió, enviado enseguida.
  const reportProblem = (cats: ProblemCategory[]) => {
    const stats = recentCallStats();
    diag(
      'voz',
      'user_report',
      {
        cats: cats.join(','),
        native: nativeModeRef.current,
        state: connState,
        sharing: screenSharing,
        peers: nativeModeRef.current ? nativeParticipants.length : roomRef.current?.remoteParticipants.size,
        ...(stats ?? {}),
      },
      'warn',
    );
    void diagLogger.flush();
  };

  const toggleCamera = async () => {
    if (nativeModeRef.current) return;
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setCameraEnabled(!cameraEnabled);
      diag('camara', cameraEnabled ? 'camera_off' : 'camera_on');
      syncRoomSnapshot(room);
    } catch (err) {
      diag('camara', 'camera_failed', errorFields(err), 'error');
      setErrorMsg('No se pudo activar la cámara.');
    }
  };

  const startNativeScreenShare = async (
    source?: NativeCaptureSource,
    audioScope: ScreenShareAudioScope = shareSystemAudio ? 'system' : 'none',
    chooseSource = false,
  ) => {
    const profile = getScreenShareProfile(screenQuality);
    const applicationAudio = audioScope === 'application';
    // Recorded before the request: a "system audio unavailable" error event can
    // arrive while start_screen_share is still pending.
    setErrorMsg(null);
    setActiveShare({ quality: screenQuality, systemAudio: audioScope !== 'none', applicationAudio });
    setStartingNativeShare(true);
    try {
      const result = await nativeBridge.startScreenShare({
        fps: profile.frameRate,
        width: profile.width,
        height: profile.height,
        bitrate_bps: profile.maxBitrate,
        ...(source ? { source_id: source.id } : {}),
        include_system_audio: audioScope === 'system',
        ...(applicationAudio ? { include_application_audio: true } : {}),
        content_hint: resolveScreenContentHint(gameMode, screenQuality),
        // With a working viewer session the preview comes from the SFU.
        preview_frames: !viewerConnected,
        // Linux: the portal remembers the last screen (no dialog); this asks it to show the dialog again.
        ...(chooseSource ? { choose_source: true } : {}),
      });
      // Older engines ignore the application scope, but receive system audio = false.
      if (applicationAudio && result?.audio_active !== true) {
        setActiveShare((prev) => (prev ? { ...prev, systemAudio: false } : prev));
        setErrorMsg('No se pudo compartir el audio de la aplicación. La transmisión sigue con solo video.');
      }
      setScreenSharing(true);
      setSourcePickerOpen(false);
      diag('pantalla', 'share_started', {
        mode: 'nativo',
        quality: screenQuality,
        width: profile.width,
        height: profile.height,
        fps: profile.frameRate,
        kbps: Math.round(profile.maxBitrate / 1000),
        audio: audioScope,
        audioActive: result?.audio_active === true,
        gameMode,
      });
    } catch (err) {
      diag('pantalla', 'share_failed', { mode: 'nativo', quality: screenQuality, audio: audioScope, ...errorFields(err) }, 'error');
      setActiveShare(null);
      const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
      if (source && isCaptureSourceGone(msg)) {
        // The window was closed (or the screen unplugged) after the list was loaded: keep the
        // picker open with a fresh list so another source can be chosen.
        setStartingNativeShare(false);
        await loadCaptureSources();
        setSourcesError(`«${source.title}» ya no está disponible (¿se cerró?). Elige otra pantalla o ventana.`);
        return;
      }
      setSourcePickerOpen(false);
      setErrorMsg(
        msg
          ? `No se pudo compartir pantalla (cliente nativo): ${msg}`
          : 'No se pudo compartir pantalla con el cliente nativo.',
      );
    } finally {
      setStartingNativeShare(false);
    }
  };

  const loadCaptureSources = async (): Promise<NativeCaptureSource[] | null> => {
    setSourcesLoading(true);
    setSourcesError(null);
    try {
      const sources = await nativeBridge.listCaptureSources();
      // No sources = Linux, where xdg-desktop-portal picks in its own dialog. Asking the shell
      // for thumbnails there would open that portal dialog an extra time (desktopCapturer).
      const thumbnails = sources.length > 0 ? await getDesktopCaptureThumbnails() : [];
      const merged = mergeCaptureThumbnails(sources, thumbnails);
      setCaptureSources(merged);
      return merged;
    } catch (err) {
      const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
      setSourcesError(msg || 'No se pudieron obtener las pantallas y ventanas disponibles.');
      return null;
    } finally {
      setSourcesLoading(false);
    }
  };

  const toggleScreenShare = async () => {
    if (nativeModeRef.current) {
      if (stoppingNativeShare) return;
      if (screenSharing) {
        // Update the UI immediately while the native capture thread drains/joins.
        setScreenSharing(false);
        setActiveShare(null);
        setNativePreviewUrl(null);
        setStoppingNativeShare(true);
        diag('pantalla', 'share_stopped', { mode: 'nativo' });
        try {
          await nativeBridge.stopScreenShare();
        } catch (err) {
          diag('pantalla', 'stop_failed', { mode: 'nativo', ...errorFields(err) }, 'error');
          const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
          setErrorMsg(
            msg
              ? `No se pudo detener la compartición de pantalla (cliente nativo): ${msg}`
              : 'No se pudo detener la compartición de pantalla con el cliente nativo.',
          );
        } finally {
          setStoppingNativeShare(false);
        }
        return;
      }
      const sources = await loadCaptureSources();
      if (sources !== null && sources.length === 0 && !isWindowsDesktop()) {
        // Linux (xdg-desktop-portal) picks the source in its own OS dialog.
        await startNativeScreenShare();
        return;
      }
      setSourcePickerOpen(true);
      return;
    }
    const room = roomRef.current;
    if (!room) return;
    if (screenSharing) {
      diag('pantalla', 'share_stopped', { mode: 'navegador' });
      try {
        await room.localParticipant.setScreenShareEnabled(false);
      } catch (err) {
        diag('pantalla', 'stop_failed', { mode: 'navegador', ...errorFields(err) }, 'error');
        console.error('[screen-share] no se pudo dejar de compartir', err);
        setErrorMsg(`No se pudo dejar de compartir pantalla: ${describeScreenShareError(err)}`);
      }
      syncRoomSnapshot(room);
      return;
    }
    try {
      // Best audio first; a browser that rejects a constraint gets a simpler request.
      const result = await startScreenShareWithFallback(
        screenShareAudioAttempts(shareSystemAudio),
        async (audio) => {
          await room.localParticipant.setScreenShareEnabled(
            true,
            buildScreenShareOptionsWithAudio(audio, screenQuality, gameMode),
            buildScreenSharePublishOptions(screenQuality, gameMode),
          );
        },
      );
      diag(
        'pantalla',
        'share_started',
        { mode: 'navegador', quality: screenQuality, audio: shareSystemAudio, audioLost: result.audioLost, gameMode },
        result.audioLost ? 'warn' : 'info',
      );
      if (result.audioLost) {
        setErrorMsg(
          `Compartiendo solo vídeo: no se pudo capturar el audio (${result.failures[result.failures.length - 1] ?? 'error desconocido'}).${screenShareBrowserHint()}`,
        );
      }
    } catch (err) {
      if (isScreenShareCancel(err)) {
        diag('pantalla', 'share_cancelled', { mode: 'navegador' });
        setErrorMsg('Se canceló la compartición de pantalla.');
      } else {
        diag('pantalla', 'share_failed', { mode: 'navegador', quality: screenQuality, ...errorFields(err) }, 'error');
        console.error('[screen-share] falló', err);
        setErrorMsg(`La compartición de pantalla falló: ${describeScreenShareError(err)}.${screenShareBrowserHint()}`);
      }
    }
    syncRoomSnapshot(room);
  };

  const setUserVolume = useCallback((identity: string, vol: number) => {
    setParticipantVolumePref(identity, vol);
    if (nativeModeRef.current) {
      void nativeBridge.setParticipantVolume(identity, sliderToGain(vol)).catch(() => undefined);
    }
    if (vol > 0 && mutedUsersRef.current[identity]) {
      setMutedUsers((prev) => ({ ...prev, [identity]: false }));
      if (nativeModeRef.current) {
        void nativeBridge.setParticipantMuted(identity, false).catch(() => undefined);
      }
    }
  }, []);

  const toggleUserMuted = useCallback((identity: string) => {
    const next = !mutedUsersRef.current[identity];
    setMutedUsers((prev) => ({ ...prev, [identity]: next }));
    if (nativeModeRef.current) {
      void nativeBridge.setParticipantMuted(identity, next).catch(() => undefined);
    }
  }, []);

  const setStreamVolume = useCallback((identity: string, vol: number) => {
    setStreamVolumePref(identity, vol);
    if (vol > 0 && mutedStreamsRef.current[identity]) {
      setMutedStreams((prev) => ({ ...prev, [identity]: false }));
    }
  }, []);

  const toggleStreamMuted = useCallback((identity: string) => {
    setMutedStreams((prev) => ({ ...prev, [identity]: !prev[identity] }));
  }, []);

  // Native mode (T7): the engine downloads a stream's audio only while its video is not
  // closed here. Browser mode applies the same rule in `syncRoomSnapshot`.
  const hiddenScreenIdentities = useMemo(
    () =>
      Array.from(
        new Set(
          remoteStreams
            .filter((s) => s.source === Track.Source.ScreenShare && hiddenTrackKeys[s.key])
            .map((s) => s.participantIdentity),
        ),
      ).sort(),
    [remoteStreams, hiddenTrackKeys],
  );
  const hiddenScreenIdentitiesKey = hiddenScreenIdentities.join('\n');
  useEffect(() => {
    hiddenScreenIdentitiesRef.current = hiddenScreenIdentities;
    if (!nativeMode) return;
    void nativeBridge.setHiddenScreenShares(hiddenScreenIdentities).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeMode, hiddenScreenIdentitiesKey]);

  // Never couple background video reception to manual stream hiding: the latter controls
  // stream audio as well. Keep the same room, camera, microphone and outgoing screen share.
  useEffect(() => {
    const previous = previousVisibilityRef.current;
    previousVisibilityRef.current = { windowVisible, windowsBackground };
    if (previous.windowVisible === windowVisible && previous.windowsBackground === windowsBackground) return;
    if (roomRef.current) syncRoomSnapshot(roomRef.current);
    if (windowsBackground) setNativePreviewUrl(null);
  }, [windowVisible, windowsBackground, syncRoomSnapshot]);

  useEffect(() => {
    if (!nativeMode || !isWindowsDesktop()) return;
    // Older native engines may not implement this optional preview-only command.
    void nativeBridge.setScreenPreviewVisible?.(!windowsBackground).catch(() => undefined);
  }, [nativeMode, windowsBackground]);

  const setStreamSubscribed = useCallback((stream: RemoteStreamMeta, subscribed: boolean) => {
    const nextHidden = { ...hiddenTrackKeysRef.current, [stream.key]: !subscribed };
    hiddenTrackKeysRef.current = nextHidden;
    setHiddenTrackKeys(nextHidden);
    if (typeof stream.pub.setSubscribed === 'function') {
      stream.pub.setSubscribed(subscribed);
    }
    if (roomRef.current) {
      syncRoomSnapshot(roomRef.current);
    }
  }, [syncRoomSnapshot]);

  const toggleTrackPin = useCallback((key: string) => {
    setPinnedTrackKey((previous) => previous === key ? null : key);
  }, []);

  const hideTrack = useCallback((entry: TrackEntry) => {
    const match = remoteStreams.find((s) => s.key === entry.key);
    if (match) {
      setStreamSubscribed(match, false);
    } else {
      const nextHidden = { ...hiddenTrackKeysRef.current, [entry.key]: true };
      hiddenTrackKeysRef.current = nextHidden;
      setHiddenTrackKeys(nextHidden);
    }
  }, [remoteStreams, setStreamSubscribed]);

  const watchOnlyStream = (target: RemoteStreamMeta) => {
    const nextHidden: Record<string, boolean> = {};
    for (const s of remoteStreams) {
      const keep = s.key === target.key;
      nextHidden[s.key] = !keep;
      if (typeof s.pub.setSubscribed === 'function') {
        s.pub.setSubscribed(keep);
      }
    }
    hiddenTrackKeysRef.current = nextHidden;
    setHiddenTrackKeys(nextHidden);
    if (roomRef.current) {
      syncRoomSnapshot(roomRef.current);
    }
  };

  // Native audio-only mode: the WebView couldn't join the viewer room, so the native
  // engine's roster drives the participant cards.
  const useNativeRoster = nativeMode && !viewerConnected && nativeParticipants.length > 0;
  const nativeCardRoster = useNativeRoster ? nativeParticipants : null;
  const viewerCardRoster = useNativeRoster ? null : participants;

  const participantCards = useMemo<ParticipantCardModel[]>(() => {
    if (nativeCardRoster) {
      const local = nativeCardRoster.filter((p) => p.is_local);
      const remotes = nativeCardRoster.filter((p) => !p.is_local);
      return [...local, ...remotes].map((p) => ({
        identity: p.identity,
        name: p.name || p.identity,
        isLocal: p.is_local,
        // Our own mic state is authoritative locally (instant feedback on toggle).
        micEnabled: p.is_local ? micEnabled : !p.mic_muted,
        screenSharing: p.is_local ? screenSharing : p.screen_sharing,
        deafened: p.is_local ? deafened : false,
        mutedByMe: !p.is_local && Boolean(mutedUsers[p.identity]),
        connection: weakConnection[p.identity],
      }));
    }
    return (viewerCardRoster ?? []).map((p) => {
      const isLocal = p.isLocal || (selfIdentity !== null && p.identity === selfIdentity);
      return {
        identity: p.identity,
        name: p.name || p.identity,
        isLocal,
        micEnabled: isLocal && nativeMode ? micEnabled : p.micEnabled,
        screenSharing: isLocal && nativeMode ? screenSharing : p.screenSharing,
        deafened: isLocal ? deafened : false,
        mutedByMe: !isLocal && Boolean(mutedUsers[p.identity]),
        connection: weakConnection[p.identity],
      };
    });
  }, [
    nativeCardRoster,
    viewerCardRoster,
    selfIdentity,
    micEnabled,
    screenSharing,
    deafened,
    mutedUsers,
    nativeMode,
    weakConnection,
  ]);

  // Native mode: your own screen share comes back from the SFU and is shown inside the
  // local broadcast tile (with its controls), never as a separate remote-style tile.
  const nativeSelfScreen = nativeMode
    ? (videoTracks.find((t) => t.isLocal && t.source === Track.Source.ScreenShare) ?? null)
    : null;
  const visibleVideoTracks = useMemo(
    () => videoTracks.filter((t) => !windowsBackground && !hiddenTrackKeys[t.key] && t !== nativeSelfScreen),
    [videoTracks, windowsBackground, hiddenTrackKeys, nativeSelfScreen],
  );
  const showLocalBroadcast = nativeMode && screenSharing;
  const hasStreams = visibleVideoTracks.length > 0 || showLocalBroadcast;

  useEffect(() => {
    if (hasStreams) setPickerOpen(false);
  }, [hasStreams]);

  useEffect(() => {
    if (!compact) setDockPickerOpen(false);
  }, [compact]);

  // Desktop overlay: call roster with who is speaking / muted (no-op without the overlay).
  const overlayVoice = useMemo<OverlayVoiceTopic>(
    () => ({
      channelName: channel.name,
      participants: participantCards.map((p) => {
        const avatarUrl = avatarByIdentity.get(p.identity);
        return {
          identity: p.identity,
          name: p.name,
          ...(avatarUrl ? { avatarUrl } : {}),
          isLocal: p.isLocal,
          speaking: speakerIds.has(p.identity) && p.micEnabled,
          micMuted: !p.micEnabled,
          deafened: Boolean(p.deafened),
          sharing: p.screenSharing,
        };
      }),
    }),
    [channel.name, participantCards, avatarByIdentity, speakerIds],
  );
  useEffect(() => {
    publishOverlayTopic(TOPIC_VOICE, overlayVoice);
  }, [overlayVoice]);
  useEffect(() => () => publishOverlayTopic(TOPIC_VOICE, null), []);

  const onDeafenedChange = stickers?.onDeafenedChange;
  useEffect(() => {
    onDeafenedChange?.(deafened);
  }, [deafened, onDeafenedChange]);

  const localNativeIdentity =
    selfIdentity ??
    nativeParticipants.find((p) => p.is_local)?.identity ??
    (stickers?.user ? `user-${stickers.user.id}` : null);
  const localNativeStreamId =
    showLocalBroadcast && localNativeIdentity
      ? streamIdFor(localNativeIdentity, Track.Source.ScreenShare)
      : null;

  const reactionSubscribe = stickers?.subscribe;
  const reactionSend = stickers?.onReact;
  const reactionUser = stickers?.user ?? null;
  const reactionCooldown = stickers?.cooldownUntil ?? 0;
  const streamReactions = useMemo(() =>
    reactionSubscribe && reactionSend ? {
      subscribe: reactionSubscribe,
      onReact: reactionSend,
      user: reactionUser,
      cooldownUntil: reactionCooldown,
      soundsEnabled: !deafened,
    } : undefined,
    [reactionSubscribe, reactionSend, reactionUser, reactionCooldown, deafened],
  );
  const localReactions = useMemo(() => streamReactions && localNativeStreamId
    ? { ...streamReactions, streamId: localNativeStreamId } : undefined,
    [streamReactions, localNativeStreamId],
  );

  const visibleStreamIds = useMemo(() => {
    const ids = new Set<string>();
    if (!compact) {
      if (localNativeStreamId) ids.add(localNativeStreamId);
      for (const entry of visibleVideoTracks) ids.add(streamIdFor(entry.participantIdentity, entry.source));
    }
    return ids;
  }, [compact, localNativeStreamId, visibleVideoTracks]);
  const visibleStreamIdsRef = useRef<Set<string>>(visibleStreamIds);
  visibleStreamIdsRef.current = visibleStreamIds;

  const availableStreamKeys = useMemo(() => {
    const keys = new Set<string>();
    if (showLocalBroadcast) keys.add(LOCAL_NATIVE_STREAM_KEY);
    for (const entry of videoTracks) {
      if (!hiddenTrackKeys[entry.key] && entry !== nativeSelfScreen) keys.add(entry.key);
    }
    // A publication survives a temporary unsubscribe. Preserve a fullscreen selection
    // (and its audio focus) through a minimize/restore and until its video track returns.
    for (const stream of remoteStreams) {
      if (!hiddenTrackKeys[stream.key]) keys.add(stream.key);
    }
    return [...keys];
  }, [showLocalBroadcast, videoTracks, nativeSelfScreen, remoteStreams, hiddenTrackKeys]);

  const {
    fullscreenStreamKey,
    isFullscreen,
    participantsPanelOpen,
    toggleFullscreen,
    toggleParticipantsPanel,
  } = useStageFullscreen({
    stageRef,
    stageMounted: !compact,
    availableStreamKeys,
  });

  const toggleLocalFullscreen = useCallback(() => toggleFullscreen(LOCAL_NATIVE_STREAM_KEY), [toggleFullscreen]);
  // Keep the existing stop/share flow and its current committed state accessible
  // from the memoized preview tile, even when its visual props have not changed.
  const toggleScreenShareRef = useRef(toggleScreenShare);
  useLayoutEffect(() => { toggleScreenShareRef.current = toggleScreenShare; }, [toggleScreenShare]);
  const stopLocalBroadcast = useCallback(() => void toggleScreenShareRef.current(), []);

  // Identity whose stream is shown fullscreen; every other stream's audio is auto-muted.
  const fullscreenAudioIdentity =
    fullscreenStreamKey === null
      ? null
      : fullscreenStreamKey === LOCAL_NATIVE_STREAM_KEY
        ? (selfIdentity ?? LOCAL_NATIVE_STREAM_KEY)
        : (videoTracks.find((t) => t.key === fullscreenStreamKey)?.participantIdentity ??
          remoteStreams.find((s) => s.key === fullscreenStreamKey)?.participantIdentity ?? null);

  const stageSize = useElementSize(stageRef, !compact);
  const effectiveStageWidth =
    stageSize.width > 0
      ? stageSize.width
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 0;
  const isFullscreenSide = isFullscreenSideStrip(effectiveStageWidth);

  const statusLabel = useMemo(() => {
    switch (connState) {
      case ConnectionState.Connected:
        if (nativeMode && nativeDeviceStatusLabel(nativeDevices)) return nativeDeviceStatusLabel(nativeDevices) as string;
        if (nativeMode && (settingsFailed || gainFailed)) return 'Revisa Ajustes › Audio';
        return nativeMode ? 'Motor nativo · Opus HQ' : 'Opus HQ · Simulcast + Dynacast';
      case ConnectionState.Reconnecting:
        return nativeMode ? 'Reconectando la voz...' : 'Reconectando WebRTC...';
      case ConnectionState.Disconnected:
        return reconnect.suspended ? 'En reposo: vuelve al despertar' : 'Desconectado';
      default:
        return 'Conectando a LiveKit...';
    }
  }, [connState, nativeMode, nativeDevices, settingsFailed, gainFailed, reconnect.suspended]);

  const isLinking =
    connState === ConnectionState.Connecting || connState === ConnectionState.Reconnecting;
  const aloneInRoom =
    connState === ConnectionState.Connected &&
    participantCards.length === 1 &&
    participantCards[0]!.isLocal;
  const showStageState = !hasStreams && (participantCards.length === 0 || aloneInRoom);

  const ringAll = () => {
    if (!onRingAll) return;
    onRingAll();
    setRingSent(true);
    window.setTimeout(() => setRingSent(false), 3000);
  };

  return (
    <section
      className={compact ? 'voice-dock' : 'voice-stage'}
      aria-label={`Sala de voz ${channel.name}`}
    >
      {/* Call reactions belong to the voice tab: the compact bar shown over other tabs
          (playlist, Neko, chat) does not draw them. */}
      {stickers && !compact && (
        <StickerReactionLayer
          subscribe={stickers.subscribe}
          soundsEnabled={!deafened}
          scatter
          accept={(r) =>
            !r.streamId ||
            (!visibleStreamIdsRef.current.has(r.streamId) && !shownElsewhereRef.current.includes(r.streamId))
          }
        />
      )}

      {/* Keep remote audio tracks permanently mounted so voice survives tab switches */}
      <div className="sr-only" aria-hidden="true">
        {audioTracks.map((entry) => {
          const isScreenAudio = entry.source === Track.Source.ScreenShareAudio;
          const vol = isScreenAudio
            ? (streamVolumes[entry.participantIdentity] ?? DEFAULT_STREAM_VOLUME)
            : (volumes[entry.participantIdentity] ?? 1);
          const gain = isScreenAudio ? streamGainFor(entry.participantIdentity) : sliderToGain(vol);
          const muted = isScreenAudio
            ? Boolean(mutedStreams[entry.participantIdentity])
            : Boolean(mutedUsers[entry.participantIdentity]);
          return (
            <RemoteAudioRenderer
              key={entry.key}
              entry={entry}
              gain={gain}
              masterGain={isScreenAudio ? streamMasterGain : masterGain}
              leveling={!isScreenAudio && listening.levelVoices}
              deafened={deafened || muted}
              autoMuted={isStreamAutoMuted(entry.source, entry.participantIdentity, fullscreenAudioIdentity)}
              outputDeviceId={audioSettings.outputDeviceId}
            />
          );
        })}
      </div>

      {compact ? (
        <div className="voice-dock-bar">
          <div className="voice-dock-info">
            <Wifi size={16} className="accent-green" />
            <div>
              <strong>{channel.name}</strong>
              <span className="voice-subtext">{statusLabel}</span>
            </div>
          </div>
          <div className="voice-dock-actions">
            <button
              type="button"
              className={`icon-btn ${!micEnabled ? 'is-off' : ''}`}
              onClick={() => void toggleMic()}
              aria-label={micEnabled ? 'Silenciar micrófono' : 'Activar micrófono'}
              title={micEnabled ? 'Silenciar micrófono' : 'Activar micrófono'}
            >
              {micEnabled ? <Mic size={16} /> : <MicOff size={16} />}
            </button>
            {stickers && (
              <div className="sticker-react-anchor dock-react-anchor">
                <button
                  type="button"
                  className={`icon-btn ${dockPickerOpen ? 'active' : ''}`}
                  aria-label="Reaccionar con sticker"
                  aria-expanded={dockPickerOpen}
                  title={
                    cooldownSec > 0
                      ? `Reaccionar con sticker (${cooldownSec} s)`
                      : stickers.dockTargetStreamId === 'neko'
                        ? 'Reaccionar con sticker al navegador'
                        : stickers.dockTargetStreamId
                          ? 'Reaccionar con sticker al video'
                          : 'Reaccionar con sticker al canal de voz'
                  }
                  onMouseDown={(e) => {
                    if (dockPickerOpen) e.stopPropagation();
                  }}
                  onClick={() => setDockPickerOpen((v) => !v)}
                >
                  <Smile size={16} />
                  {cooldownSec > 0 && <span className="dock-react-cooldown">{cooldownSec}</span>}
                </button>
                {dockPickerOpen && (
                  <StickerPicker
                    user={stickers.user}
                    disabled={cooldownSec > 0}
                    notice={
                      cooldownSec > 0
                        ? `Espera ${cooldownSec} s para volver a reaccionar`
                        : 'Un sticker cada 5 s'
                    }
                    onClose={closeDockPicker}
                    onPick={(sticker) => {
                      if (stickers.dockTargetStreamId) stickers.onReact(sticker.id, stickers.dockTargetStreamId);
                      else stickers.onReact(sticker.id);
                      closeDockPicker();
                    }}
                  />
                )}
              </div>
            )}
            <button
              type="button"
              className={`icon-btn ${deafened ? 'is-off' : ''}`}
              onClick={() => void toggleDeafen()}
              aria-label={deafened ? 'Activar audio' : 'Ensordecer'}
              title={deafened ? 'Activar audio' : 'Ensordecer'}
            >
              {deafened ? <HeadphoneOff size={16} /> : <Headphones size={16} />}
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={onExpand}
              aria-label="Ver sala"
              title="Volver al escenario de voz"
            >
              <Maximize2 size={15} />
              <span className="voice-dock-label">Ver sala</span>
            </button>
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={onLeave}
              aria-label="Colgar llamada"
              title="Colgar llamada"
            >
              <PhoneOff size={15} />
            </button>
          </div>
        </div>
      ) : (
        <>
          <header className="stage-header">
            <div className="stage-title">
              <Volume2 size={20} className="accent-green" />
              <h2>{channel.name}</h2>
              <span className="pill-quality">{statusLabel}</span>
            </div>
            <div className="stage-actions">
              {onRingAll && (
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={ringAll}
                  title="Hacer sonar el timbre a todos los conectados que no están en esta sala"
                >
                  <PhoneCall size={14} />
                  {ringSent ? 'Llamando a todos...' : 'Llamar a todos'}
                </button>
              )}
            </div>
          </header>

          {errorMsg && (
            <div className="alert-banner" role="alert">
              {errorMsg}
            </div>
          )}
          {nativeMode && connState === ConnectionState.Connected && nativeDeviceNotices(nativeDevices).length > 0 && (
            <div className="warn-banner" role="status">
              {nativeDeviceNotices(nativeDevices).join(' ')}
            </div>
          )}
          {nativeMode && connState === ConnectionState.Connected && (settingsFailed || gainFailed) && (
            <div className="warn-banner" role="alert">
              {settingsFailed && 'No se pudieron aplicar los cambios de audio. Revisa el micrófono activo en Ajustes › Audio. '}
              {gainFailed && 'No se pudo ajustar la ganancia del micrófono. Vuelve a mover el control de ganancia.'}
            </div>
          )}
          {micWarning && (
            <div className="warn-banner" role="status">
              {micWarning}
            </div>
          )}
          {talkingWhileMuted && (
            <div className="warn-banner" role="status">
              Estás hablando con el micro silenciado.{' '}
              <button type="button" className="btn-ghost" onClick={() => void toggleMic()}>
                Activar micro
              </button>
            </div>
          )}

          <div className="voice-content">
            {remoteStreams.length > 0 && (
              <div className="streams-selector-bar">
                <span className="streams-selector-label">Transmisiones activas:</span>
                <div className="streams-selector-chips">
                  {remoteStreams.map((stream) => {
                    const watching = stream.isSubscribed && !hiddenTrackKeys[stream.key];
                    const kindLabel =
                      stream.source === Track.Source.ScreenShare ? 'Pantalla' : 'Cámara';
                    return (
                      <div
                        key={stream.key}
                        className={`stream-chip ${watching ? 'is-watching' : ''}`}
                      >
                        <button
                          type="button"
                          className="stream-chip-toggle"
                          onClick={() => setStreamSubscribed(stream, !watching)}
                          title={
                            watching
                              ? 'Cerrar transmisión (dejar de recibirla)'
                              : 'Ver esta transmisión'
                          }
                        >
                          {watching ? <EyeOff size={13} /> : <Eye size={13} />}
                          <span>
                            {stream.participantName} · {kindLabel}
                          </span>
                          <small>{watching ? 'Viendo' : 'Cerrada'}</small>
                        </button>
                        {remoteStreams.length > 1 && (
                          <button
                            type="button"
                            className="stream-chip-only"
                            onClick={() => watchOnlyStream(stream)}
                            title="Ver únicamente esta transmisión"
                          >
                            Solo ver
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div
              ref={stageRef}
              className={`stage-area ${hasStreams ? 'has-streams' : 'no-streams'}${
                isFullscreen
                  ? ` is-fullscreen ${isFullscreenSide ? 'is-fullscreen-side' : 'is-fullscreen-bottom'}`
                  : ''
              }`}
            >
              {hasStreams && (
                <div className="stage-streams">
                  <div className="video-grid">
                    {showLocalBroadcast && (
                      <MemoLocalNativeBroadcastTile
                        qualityLabel={screenShareQualityLabel(activeShare?.quality ?? screenQuality)}
                        systemAudio={activeShare?.systemAudio ?? shareSystemAudio}
                        applicationAudio={activeShare?.applicationAudio}
                        encoderNotice={activeShare?.encoderNotice ?? null}
                        previewTrack={nativeSelfScreen?.track ?? null}
                        previewUrl={nativePreviewUrl}
                        isFullscreen={fullscreenStreamKey === LOCAL_NATIVE_STREAM_KEY}
                        isHiddenByFullscreen={
                          isFullscreen && fullscreenStreamKey !== LOCAL_NATIVE_STREAM_KEY
                        }
                        participantsPanelOpen={participantsPanelOpen}
                        onToggleFullscreen={toggleLocalFullscreen}
                        onToggleParticipantsPanel={toggleParticipantsPanel}
                        onStop={stopLocalBroadcast}
                        reactions={localReactions}
                      />
                    )}
                    {visibleVideoTracks.map((entry) => {
                      const isScreen = entry.source === Track.Source.ScreenShare;
                      const tileMuted = isScreen
                        ? Boolean(mutedStreams[entry.participantIdentity])
                        : Boolean(mutedUsers[entry.participantIdentity]);
                      const tileVolume = isScreen
                        ? (streamVolumes[entry.participantIdentity] ?? DEFAULT_STREAM_VOLUME)
                        : (volumes[entry.participantIdentity] ?? 1);
                      const tileIsFullscreen = fullscreenStreamKey === entry.key;
                      return (
                        <VoiceTrackTile
                          key={entry.key}
                          entry={entry}
                          isSpeaking={speakerIds.has(entry.participantIdentity)}
                          isPinned={pinnedTrackKey === entry.key}
                          isMuted={tileMuted}
                          volume={tileVolume}
                          isFullscreen={tileIsFullscreen}
                          isHiddenByFullscreen={isFullscreen && !tileIsFullscreen}
                          participantsPanelOpen={participantsPanelOpen}
                          onTogglePin={toggleTrackPin}
                          onToggleMute={isScreen ? toggleStreamMuted : toggleUserMuted}
                          onVolumeChange={isScreen ? setStreamVolume : setUserVolume}
                          onToggleFullscreen={toggleFullscreen}
                          onToggleParticipantsPanel={toggleParticipantsPanel}
                          onHide={hideTrack}
                          reactions={streamReactions}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {showStageState && (
                <div className="stage-solo">
                  {participantCards.length === 0 && isLinking ? (
                    <EmptyState
                      art="tape"
                      busy
                      title={connState === ConnectionState.Reconnecting ? 'Reconectando…' : 'Rebobinando…'}
                      description={`Conectando con ${channel.name}. Tu micro estará listo en un momento.`}
                    />
                  ) : participantCards.length === 0 ? (
                    <EmptyState
                      art="signal"
                      title="Sin señal"
                      description={
                        reconnect.suspended
                          ? 'El equipo se fue a dormir y saliste de la sala. Vuelves solo al despertarlo.'
                          : reconnect.gaveUp
                            ? 'No se pudo volver a la sala tras varios intentos. Se reintenta solo cuando vuelva la red.'
                            : 'Se perdió la conexión con la sala de voz.'
                      }
                      actions={
                        <>
                          <button type="button" className="btn-primary" onClick={reconnect.retryNow}>
                            <RotateCw size={15} />
                            Reintentar
                          </button>
                          <button type="button" className="btn-danger" onClick={onLeave}>
                            <PhoneOff size={15} />
                            Salir de la sala
                          </button>
                        </>
                      }
                    />
                  ) : (
                    <EmptyState
                      art="vinyl"
                      title="Pista vacía"
                      description="Aún no ha llegado nadie. Avisa al resto o pon algo de música mientras tanto."
                      actions={
                        onRingAll ? (
                          <button type="button" className="btn-primary" onClick={ringAll}>
                            <PhoneCall size={15} />
                            {ringSent ? 'Llamando a todos...' : 'Llamar a todos'}
                          </button>
                        ) : undefined
                      }
                    />
                  )}
                </div>
              )}

              {(!isFullscreen || participantsPanelOpen) && participantCards.length > 0 && (
                <div
                  className={`stage-participants ${
                    isFullscreen
                      ? isFullscreenSide
                        ? 'is-side'
                        : 'is-bottom'
                      : hasStreams || aloneInRoom
                        ? 'is-strip'
                        : 'is-full'
                  }`}
                >
                  <AdaptiveGrid
                    gap={isFullscreen || hasStreams ? 8 : 12}
                    maxTileWidth={isFullscreen ? 200 : hasStreams || aloneInRoom ? 280 : 480}
                    ariaLabel="Participantes en la sala de voz"
                  >
                    {participantCards.map((p) => {
                      const isSpeaking = speakerIds.has(p.identity);
                      const isMuted = Boolean(mutedUsers[p.identity]);
                      const vol = volumes[p.identity] ?? 1;
                      return (
                        <VoiceParticipantTile
                          key={p.identity}
                          {...p}
                          avatarSrc={avatarByIdentity.get(p.identity)}
                          isSpeaking={isSpeaking}
                          isMuted={isMuted}
                          volume={vol}
                          onToggleMute={toggleUserMuted}
                          onVolumeChange={setUserVolume}
                        />
                      );
                    })}
                  </AdaptiveGrid>
                </div>
              )}
            </div>
          </div>

          <footer className="voice-controls">
            <button
              type="button"
              className={`control-btn ${!micEnabled ? 'off' : ''}`}
              onClick={() => void toggleMic()}
              aria-label={micEnabled ? 'Silenciar' : 'Activar mic'}
              title={micEnabled ? 'Silenciar' : 'Activar mic'}
            >
              {micEnabled ? <Mic size={18} /> : <MicOff size={18} />}
              <span>{micEnabled ? 'Silenciar' : 'Activar mic'}</span>
            </button>

            <button
              type="button"
              className={`control-btn ${deafened ? 'off' : ''}`}
              onClick={() => void toggleDeafen()}
              aria-label={deafened ? 'Quitar ensordecido' : 'Ensordecer'}
              title={deafened ? 'Quitar ensordecido' : 'Ensordecer'}
            >
              {deafened ? <HeadphoneOff size={18} /> : <Headphones size={18} />}
              <span>{deafened ? 'Quitar ensordecido' : 'Ensordecer'}</span>
            </button>

            {androidApp && audioRoutes.routes.length > 1 && (
              <button
                type="button"
                className="control-btn"
                onClick={() => {
                  const list = audioRoutes.routes;
                  const at = audioRoutes.current ? list.indexOf(audioRoutes.current) : -1;
                  audioRoutes.select(list[(at + 1) % list.length]!);
                }}
                aria-label={`Cambiar salida de audio (ahora: ${ROUTE_LABEL[audioRoutes.current ?? 'speaker']})`}
                title={`Salida: ${ROUTE_LABEL[audioRoutes.current ?? 'speaker']}. Toca para cambiar`}
              >
                {audioRoutes.current === 'bluetooth' ? (
                  <Bluetooth size={18} />
                ) : audioRoutes.current === 'earpiece' ? (
                  <Ear size={18} />
                ) : audioRoutes.current === 'wired' ? (
                  <Headphones size={18} />
                ) : (
                  <Volume2 size={18} />
                )}
                <span>{ROUTE_LABEL[audioRoutes.current ?? 'speaker']}</span>
              </button>
            )}

            {/* La app Android solo recibe vídeo: enviar cámara o pantalla no está en la v1 (plan Android §1). */}
            {!androidApp && (
            <button
              type="button"
              className={`control-btn ${cameraEnabled ? 'active' : ''}`}
              onClick={() => void toggleCamera()}
              disabled={nativeMode}
              aria-label={cameraEnabled ? 'Apagar cámara' : 'Cámara'}
              title={nativeMode ? 'Cámara web deshabilitada en modo nativo' : cameraEnabled ? 'Apagar cámara' : 'Cámara'}
            >
              {cameraEnabled ? <Video size={18} /> : <VideoOff size={18} />}
              <span>{cameraEnabled ? 'Apagar cámara' : 'Cámara'}</span>
            </button>
            )}

            {!androidApp && (
            <ScreenShareMenu
              sharing={screenSharing}
              disabled={stoppingNativeShare}
              settings={shareSettings}
              suggestion={shareSuggestion}
              onChange={updateShareSettings}
              onStart={() => void toggleScreenShare()}
              onStop={() => void toggleScreenShare()}
              onChooseOther={
                nativeMode && isLinuxDesktop() ? () => void startNativeScreenShare(undefined, undefined, true) : undefined
              }
            />
            )}

            <ScreenSourcePickerModal
              open={sourcePickerOpen && !screenSharing && connState !== ConnectionState.Disconnected}
              sources={captureSources}
              loading={sourcesLoading}
              error={sourcesError}
              starting={startingNativeShare}
              qualitySummary={summarizeScreenShareSettings(
                isWindowsDesktop() ? { ...shareSettings, systemAudio: true } : shareSettings,
              )}
              showAudioScope={isWindowsDesktop()}
              defaultSystemAudio={shareSystemAudio}
              onRefresh={() => void loadCaptureSources()}
              onConfirm={(source, audioScope) => void startNativeScreenShare(source, audioScope)}
              onFallbackPrimary={() => void startNativeScreenShare(undefined, isWindowsDesktop() ? 'none' : undefined)}
              onClose={() => {
                if (!startingNativeShare) setSourcePickerOpen(false);
              }}
            />

            {stickers && !hasStreams && (
              <div className="sticker-react-anchor">
                <button
                  type="button"
                  className={`control-btn ${pickerOpen ? 'active' : ''}`}
                  aria-label="Reaccionar con sticker"
                  aria-expanded={pickerOpen}
                  onMouseDown={(e) => {
                    if (pickerOpen) e.stopPropagation();
                  }}
                  onClick={() => setPickerOpen((v) => !v)}
                >
                  <Smile size={18} />
                  <span>{cooldownSec > 0 ? `Reaccionar (${cooldownSec} s)` : 'Reaccionar'}</span>
                </button>
                {pickerOpen && (
                  <StickerPicker
                    user={stickers.user}
                    disabled={cooldownSec > 0}
                    notice={
                      cooldownSec > 0
                        ? `Espera ${cooldownSec} s para volver a reaccionar`
                        : 'Un sticker cada 5 s'
                    }
                    onClose={closeFooterPicker}
                    onPick={(sticker) => {
                      stickers.onReact(sticker.id);
                      closeFooterPicker();
                    }}
                  />
                )}
              </div>
            )}

            <MixerMenu />

            {stickers && <StickerSoundControl />}

            <ReportProblemButton onSubmit={reportProblem} />

            <button type="button" className="control-btn danger" aria-label="Colgar" title="Colgar" onClick={onLeave}>
              <PhoneOff size={18} />
              <span>Colgar</span>
            </button>
          </footer>
        </>
      )}
    </section>
  );
}
