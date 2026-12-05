import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Room,
  RoomEvent,
  Track,
  ConnectionState,
  type LocalTrackPublication,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import {
  Mic,
  MicOff,
  Headphones,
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
  Pin,
  PinOff,
  EyeOff,
  Eye,
  Wifi,
} from 'lucide-react';
import { api } from '../api/client.js';
import type { Channel } from '../types/discord.js';
import {
  buildScreenShareOptions,
  createVoiceRoomOptions,
  getScreenShareProfile,
  resolveLiveKitServerUrl,
  type ScreenShareQuality,
} from '../utils/voiceConfig.js';
import { playVoiceCue } from '../utils/soundEffects.js';
import { DEFAULT_AUDIO_SETTINGS, type AudioSettings } from '../utils/audioSettings.js';
import { createRnnoiseTrackProcessor } from '../utils/rnnoiseProcessor.js';
import {
  isViewerParticipant,
  nativeBridge,
  type NativeBridgeEvent,
} from '../utils/nativeBridge.js';

function stripViewerSuffix(identity: string): string {
  return identity.endsWith('-viewer') ? identity.slice(0, -'-viewer'.length) : identity;
}

interface VoiceStageProps {
  channel: Channel;
  compact: boolean;
  audioSettings?: AudioSettings;
  onExpand: () => void;
  onLeave: () => void;
  onRingAll?: () => void;
}

interface TrackEntry {
  key: string;
  participantIdentity: string;
  participantName: string;
  isLocal: boolean;
  source: Track.Source;
  track: Track;
}

interface RemoteStreamMeta {
  key: string;
  participantIdentity: string;
  participantName: string;
  source: Track.Source;
  isSubscribed: boolean;
  pub: RemoteTrackPublication;
}

function TrackVideoTile({
  entry,
  isSpeaking,
  isPinned,
  isMuted,
  volume,
  onTogglePin,
  onToggleMute,
  onVolumeChange,
  onHide,
}: {
  entry: TrackEntry;
  isSpeaking: boolean;
  isPinned: boolean;
  isMuted: boolean;
  volume: number;
  onTogglePin: () => void;
  onToggleMute: () => void;
  onVolumeChange: (vol: number) => void;
  onHide: () => void;
}) {
  const tileRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    entry.track.attach(el);
    return () => {
      entry.track.detach(el);
    };
  }, [entry.track]);

  const isScreen = entry.source === Track.Source.ScreenShare;

  const handleFullscreen = () => {
    const el = tileRef.current;
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen?.();
    } else {
      void el.requestFullscreen?.();
    }
  };

  return (
    <div
      ref={tileRef}
      className={`video-tile ${isScreen ? 'video-tile-screen' : ''} ${
        isSpeaking ? 'speaking' : ''
      } ${isPinned ? 'is-pinned' : ''}`}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={entry.isLocal}
        className="tile-video"
      />
      <div className="tile-label">
        <span>
          {entry.participantName}
          {entry.isLocal ? ' (Tú)' : ''}
          {isScreen ? ' · Pantalla' : ''}
        </span>
        <div className="tile-controls">
          {!entry.isLocal && (
            <>
              <button
                type="button"
                className={`icon-btn-sm ${isMuted ? 'is-off' : ''}`}
                onClick={onToggleMute}
                title={isMuted ? 'Activar audio de este usuario' : 'Silenciar a este usuario'}
              >
                {isMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => onVolumeChange(Number(e.target.value))}
                className="tile-volume-slider"
                aria-label={`Volumen de ${entry.participantName}`}
                title={`Volumen: ${Math.round((isMuted ? 0 : volume) * 100)}%`}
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
          <button
            type="button"
            className="icon-btn-sm"
            onClick={handleFullscreen}
            title="Pantalla completa"
          >
            <Maximize2 size={14} />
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
    </div>
  );
}

function RemoteAudioRenderer({
  entry,
  volume,
  deafened,
  outputDeviceId,
}: {
  entry: TrackEntry;
  volume: number;
  deafened: boolean;
  outputDeviceId: string;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    entry.track.attach(el);

    return () => {
      entry.track.detach(el);
    };
  }, [entry.track]);

  useEffect(() => {
    const el = audioRef.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (!el) return;
    const clamped = Math.min(1, Math.max(0, volume));
    el.muted = deafened || clamped === 0;
    el.volume = clamped;
    if (outputDeviceId && typeof el.setSinkId === 'function') {
      void el.setSinkId(outputDeviceId).catch(() => undefined);
    }
  }, [volume, deafened, outputDeviceId]);

  return <audio ref={audioRef} autoPlay playsInline />;
}

export function VoiceStage({
  channel,
  compact,
  audioSettings = DEFAULT_AUDIO_SETTINGS,
  onExpand,
  onLeave,
  onRingAll,
}: VoiceStageProps) {
  const [ringSent, setRingSent] = useState(false);
  const roomRef = useRef<Room | null>(null);
  const audioSettingsRef = useRef(audioSettings);
  audioSettingsRef.current = audioSettings;
  const [connState, setConnState] = useState<ConnectionState>(ConnectionState.Connecting);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [micWarning, setMicWarning] = useState<string | null>(null);

  const [micEnabled, setMicEnabled] = useState(true);
  const [deafened, setDeafened] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [screenSharing, setScreenSharing] = useState(false);
  const [shareSystemAudio, setShareSystemAudio] = useState(true);
  const [screenQuality, setScreenQuality] = useState<ScreenShareQuality>('720p30');

  const [participants, setParticipants] = useState<Participant[]>([]);
  const [videoTracks, setVideoTracks] = useState<TrackEntry[]>([]);
  const [audioTracks, setAudioTracks] = useState<TrackEntry[]>([]);
  const [remoteStreams, setRemoteStreams] = useState<RemoteStreamMeta[]>([]);
  const [speakerIds, setSpeakerIds] = useState<Set<string>>(new Set());
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [mutedUsers, setMutedUsers] = useState<Record<string, boolean>>({});
  const [pinnedTrackKey, setPinnedTrackKey] = useState<string | null>(null);
  const [hiddenTrackKeys, setHiddenTrackKeys] = useState<Record<string, boolean>>({});
  // Native mode: audio + outgoing screen share run in discord2-native-client; the browser Room
  // only joins with a subscribe-only viewer token to render remote video.
  const [nativeMode, setNativeMode] = useState(false);
  const nativeModeRef = useRef(false);
  const [selfIdentity, setSelfIdentity] = useState<string | null>(null);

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
    setParticipants(allParticipants);

    const nextVideos: TrackEntry[] = [];
    const nextAudios: TrackEntry[] = [];
    const nextRemoteStreams: RemoteStreamMeta[] = [];

    const collectFrom = (p: Participant, isLocal: boolean) => {
      p.trackPublications.forEach((pub) => {
        const key = `${p.identity}-${pub.trackSid || pub.source}`;
        if (native && !p.isLocal && pub.kind === Track.Kind.Audio) {
          // Remote audio is played by the native engine; never download it in the WebView.
          const remotePub = pub as RemoteTrackPublication;
          if (remotePub.isSubscribed && typeof remotePub.setSubscribed === 'function') {
            remotePub.setSubscribed(false);
          }
          return;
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
          nextVideos.push(entry);
        } else if (pub.kind === Track.Kind.Audio && !isLocal) {
          nextAudios.push(entry);
        }
      });
    };

    if (!native) {
      collectFrom(room.localParticipant, true);
    }
    remotes.forEach((rp) => collectFrom(rp, rp.identity === selfNativeId));

    setVideoTracks(nextVideos);
    setAudioTracks(nextAudios);
    setRemoteStreams(nextRemoteStreams);
    if (!native) {
      setMicEnabled(room.localParticipant.isMicrophoneEnabled);
      setCameraEnabled(room.localParticipant.isCameraEnabled);
      setScreenSharing(room.localParticipant.isScreenShareEnabled);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let nativeJoined = false;
    let unsubscribeBridge: (() => void) | null = null;
    const room = new Room(createVoiceRoomOptions(audioSettingsRef.current));
    roomRef.current = room;

    const isSelfNative = (identity: string) =>
      nativeModeRef.current && identity === stripViewerSuffix(room.localParticipant.identity);
    const shouldIgnorePeer = (p?: Participant) =>
      !p || isViewerParticipant(p) || isSelfNative(p.identity);

    const handleBridgeEvent = (ev: NativeBridgeEvent) => {
      if (cancelled) return;
      const data = ev.data ?? {};
      switch (ev.event) {
        case 'mic_muted_changed':
          if (typeof data.muted === 'boolean') setMicEnabled(!data.muted);
          break;
        case 'deafened_changed':
          if (typeof data.deafened === 'boolean') setDeafened(data.deafened);
          break;
        case 'screen_share_state_changed':
          if (typeof data.active === 'boolean') setScreenSharing(data.active);
          break;
        case 'active_speakers_changed': {
          const ids = Array.isArray(data.speaker_ids) ? data.speaker_ids.map(String) : [];
          setSpeakerIds(new Set(ids.filter((id) => !id.endsWith('-viewer'))));
          break;
        }
        case 'connection_state_changed': {
          const state = String(data.state ?? '').toLowerCase();
          if (nativeJoined && (state.includes('disconnect') || state.includes('fail'))) {
            setConnState(ConnectionState.Disconnected);
            setErrorMsg('El cliente nativo se desconectó de la sala de voz.');
          }
          break;
        }
        case 'error':
          setErrorMsg(
            typeof data.message === 'string' && data.message
              ? `Cliente nativo: ${data.message}`
              : 'Error en el cliente nativo.',
          );
          break;
        case 'bridge_disconnected':
          nativeJoined = false;
          setConnState(ConnectionState.Disconnected);
          setErrorMsg('Se perdió la conexión con el cliente nativo.');
          void room.disconnect();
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
        if (!cancelled) setConnState(state);
      })
      .on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => {
        if (!cancelled && !shouldIgnorePeer(p)) playVoiceCue('peerJoin');
        handleRefresh();
      })
      .on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        if (!cancelled && !shouldIgnorePeer(p)) playVoiceCue('peerLeave');
        handleRefresh();
      })
      .on(RoomEvent.TrackSubscribed, (_track: RemoteTrack, _pub: RemoteTrackPublication, _p: RemoteParticipant) => {
        handleRefresh();
      })
      .on(RoomEvent.TrackUnsubscribed, handleRefresh)
      .on(RoomEvent.TrackPublished, handleRefresh)
      .on(RoomEvent.TrackUnpublished, handleRefresh)
      .on(RoomEvent.TrackMuted, handleRefresh)
      .on(RoomEvent.TrackUnmuted, handleRefresh)
      .on(RoomEvent.LocalTrackPublished, (_pub: LocalTrackPublication) => handleRefresh())
      .on(RoomEvent.LocalTrackUnpublished, handleRefresh)
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        if (!cancelled) {
          setSpeakerIds(
            new Set(speakers.filter((s) => !isViewerParticipant(s)).map((s) => s.identity)),
          );
        }
      })
      .on(RoomEvent.Disconnected, () => {
        if (!cancelled) setConnState(ConnectionState.Disconnected);
      });

    (async () => {
      try {
        setErrorMsg(null);
        setMicWarning(null);
        setConnState(ConnectionState.Connecting);

        const bridgeAvailable = await nativeBridge.connect();
        if (cancelled) return;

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
            await nativeBridge.joinRoom(serverUrl, res.token);
            nativeJoined = true;
            if (cancelled) return;

            setConnState(ConnectionState.Connected);
            playVoiceCue('join');
            void nativeBridge
              .getStatus()
              .then((status) => {
                if (cancelled || !status) return;
                if (typeof status.mic_muted === 'boolean') setMicEnabled(!status.mic_muted);
                if (typeof status.deafened === 'boolean') setDeafened(status.deafened);
                if (typeof status.screen_sharing === 'boolean') {
                  setScreenSharing(status.screen_sharing);
                }
              })
              .catch(() => undefined);

            try {
              await room.connect(serverUrl, res.viewerToken);
              if (cancelled) {
                await room.disconnect();
                return;
              }
              syncRoomSnapshot(room);
            } catch {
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
        playVoiceCue('join');

        try {
          await room.localParticipant.setMicrophoneEnabled(true);
          if (audioSettingsRef.current.rnnoiseEnabled) {
            const micPub = room.localParticipant.getTrackPublication?.(Track.Source.Microphone);
            const localTrack = micPub?.track as { setProcessor?: (p: unknown) => Promise<void> } | undefined;
            if (localTrack?.setProcessor) {
              await localTrack.setProcessor(createRnnoiseTrackProcessor()).catch(() => undefined);
            }
          }
        } catch {
          setMicEnabled(false);
          setMicWarning('No se pudo activar el micrófono; estás conectado en modo escucha.');
        }

        syncRoomSnapshot(room);
      } catch (err) {
        if (!cancelled) {
          setConnState(ConnectionState.Disconnected);
          setErrorMsg(err instanceof Error ? err.message : 'Error al conectar con la sala de voz');
        }
      }
    })();

    return () => {
      cancelled = true;
      roomRef.current = null;
      playVoiceCue('leave');
      unsubscribeBridge?.();
      if (nativeModeRef.current) {
        nativeModeRef.current = false;
        void nativeBridge.leaveRoom().catch(() => undefined);
      }
      void room.disconnect();
    };
  }, [channel.id, syncRoomSnapshot]);

  // Apply live audio settings changes (mic, output device, filters, RNNoise) while in call
  useEffect(() => {
    const room = roomRef.current;
    if (!room || connState !== ConnectionState.Connected) return;

    if (nativeMode) {
      void nativeBridge
        .setAudioSettings({
          input_device_id: audioSettings.inputDeviceId || undefined,
          output_device_id: audioSettings.outputDeviceId || undefined,
          rnnoise_enabled: audioSettings.rnnoiseEnabled,
          stereo_music_mode: audioSettings.stereoMusicMode,
        })
        .catch(() => undefined);
      return;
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
            noiseSuppression: audioSettings.noiseSuppression,
            autoGainControl: audioSettings.autoGainControl,
            channelCount: audioSettings.stereoMusicMode ? 2 : 1,
            sampleRate: 48000,
          })
          .catch(() => undefined);
      }
      if (audioSettings.rnnoiseEnabled) {
        if (localTrack?.setProcessor && !localTrack.getProcessor?.()) {
          await localTrack.setProcessor(createRnnoiseTrackProcessor()).catch(() => undefined);
        }
      } else if (localTrack?.stopProcessor && localTrack.getProcessor?.()) {
        await localTrack.stopProcessor().catch(() => undefined);
      }
    })();
  }, [audioSettings, connState, nativeMode]);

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
      playVoiceCue(next ? 'unmute' : 'mute');
      if (next && deafened) {
        setDeafened(false);
      }
      setMicWarning(null);
      syncRoomSnapshot(room);
    } catch {
      setMicWarning('Permiso de micrófono denegado o dispositivo no disponible.');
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

  const toggleCamera = async () => {
    if (nativeModeRef.current) return;
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setCameraEnabled(!cameraEnabled);
      syncRoomSnapshot(room);
    } catch {
      setErrorMsg('No se pudo activar la cámara.');
    }
  };

  const toggleScreenShare = async () => {
    if (nativeModeRef.current) {
      try {
        if (screenSharing) {
          await nativeBridge.stopScreenShare();
          setScreenSharing(false);
        } else {
          const profile = getScreenShareProfile(screenQuality);
          await nativeBridge.startScreenShare({
            fps: profile.frameRate,
            width: profile.width,
            height: profile.height,
            bitrate_bps: profile.maxBitrate,
            include_system_audio: shareSystemAudio,
          });
          setScreenSharing(true);
        }
      } catch (err) {
        setErrorMsg(
          err instanceof Error && err.message
            ? `No se pudo compartir pantalla (cliente nativo): ${err.message}`
            : 'No se pudo compartir pantalla con el cliente nativo.',
        );
      }
      return;
    }
    const room = roomRef.current;
    if (!room) return;
    try {
      await room.localParticipant.setScreenShareEnabled(
        !screenSharing,
        buildScreenShareOptions(shareSystemAudio, screenQuality),
      );
      syncRoomSnapshot(room);
    } catch {
      setErrorMsg('Se canceló o falló la compartición de pantalla.');
    }
  };

  const setUserVolume = (identity: string, vol: number) => {
    setVolumes((prev) => ({ ...prev, [identity]: vol }));
    if (nativeModeRef.current) {
      void nativeBridge.setParticipantVolume(identity, vol).catch(() => undefined);
    }
    if (vol > 0 && mutedUsers[identity]) {
      setMutedUsers((prev) => ({ ...prev, [identity]: false }));
      if (nativeModeRef.current) {
        void nativeBridge.setParticipantMuted(identity, false).catch(() => undefined);
      }
    }
  };

  const toggleUserMuted = (identity: string) => {
    const next = !mutedUsers[identity];
    setMutedUsers((prev) => ({ ...prev, [identity]: next }));
    if (nativeModeRef.current) {
      void nativeBridge.setParticipantMuted(identity, next).catch(() => undefined);
    }
  };

  const setStreamSubscribed = (stream: RemoteStreamMeta, subscribed: boolean) => {
    setHiddenTrackKeys((prev) => ({ ...prev, [stream.key]: !subscribed }));
    if (typeof stream.pub.setSubscribed === 'function') {
      stream.pub.setSubscribed(subscribed);
    }
    if (roomRef.current) {
      syncRoomSnapshot(roomRef.current);
    }
  };

  const watchOnlyStream = (target: RemoteStreamMeta) => {
    const nextHidden: Record<string, boolean> = {};
    for (const s of remoteStreams) {
      const keep = s.key === target.key;
      nextHidden[s.key] = !keep;
      if (typeof s.pub.setSubscribed === 'function') {
        s.pub.setSubscribed(keep);
      }
    }
    setHiddenTrackKeys(nextHidden);
    if (roomRef.current) {
      syncRoomSnapshot(roomRef.current);
    }
  };

  const statusLabel = useMemo(() => {
    switch (connState) {
      case ConnectionState.Connected:
        return nativeMode ? 'Motor nativo · Opus HQ' : 'Opus HQ · Simulcast + Dynacast';
      case ConnectionState.Reconnecting:
        return 'Reconectando WebRTC...';
      case ConnectionState.Disconnected:
        return 'Desconectado';
      default:
        return 'Conectando a LiveKit...';
    }
  }, [connState, nativeMode]);

  return (
    <section
      className={compact ? 'voice-dock' : 'voice-stage'}
      aria-label={`Sala de voz ${channel.name}`}
    >
      {/* Keep remote audio tracks permanently mounted so voice survives tab switches */}
      <div className="sr-only" aria-hidden="true">
        {audioTracks.map((entry) => (
          <RemoteAudioRenderer
            key={entry.key}
            entry={entry}
            volume={volumes[entry.participantIdentity] ?? 1}
            deafened={deafened || Boolean(mutedUsers[entry.participantIdentity])}
            outputDeviceId={audioSettings.outputDeviceId}
          />
        ))}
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
              title={micEnabled ? 'Silenciar micrófono' : 'Activar micrófono'}
            >
              {micEnabled ? <Mic size={16} /> : <MicOff size={16} />}
            </button>
            <button
              type="button"
              className={`icon-btn ${deafened ? 'is-off' : ''}`}
              onClick={() => void toggleDeafen()}
              title={deafened ? 'Activar audio' : 'Ensordecer'}
            >
              {deafened ? <HeadphoneOff size={16} /> : <Headphones size={16} />}
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={onExpand}
              title="Volver al escenario de voz"
            >
              <Maximize2 size={15} />
              Ver sala
            </button>
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={onLeave}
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
                  onClick={() => {
                    onRingAll();
                    setRingSent(true);
                    window.setTimeout(() => setRingSent(false), 3000);
                  }}
                  title="Hacer sonar el timbre a todos los conectados que no están en esta sala"
                >
                  <PhoneCall size={14} />
                  {ringSent ? 'Llamando a todos...' : 'Llamar a todos'}
                </button>
              )}
              <select
                value={screenQuality}
                onChange={(e) => setScreenQuality(e.target.value as ScreenShareQuality)}
                aria-label="Calidad de transmisión de pantalla"
                title="Calidad al compartir pantalla"
                disabled={screenSharing}
                className="screen-quality-select"
              >
                <option value="720p30">720p 30fps (1.5 Mbps)</option>
                <option value="1080p30">1080p 30fps (2.5 Mbps)</option>
                <option value="1080p60">1080p 60fps (3.8 Mbps)</option>
              </select>
              <label className="checkbox-inline" title="Capturar audio del sistema/pestaña al compartir">
                <input
                  type="checkbox"
                  checked={shareSystemAudio}
                  onChange={(e) => setShareSystemAudio(e.target.checked)}
                />
                Audio sistema
              </label>
            </div>
          </header>

          {errorMsg && (
            <div className="alert-banner" role="alert">
              {errorMsg}
            </div>
          )}
          {micWarning && (
            <div className="warn-banner" role="status">
              {micWarning}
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

            {videoTracks.some((t) => !hiddenTrackKeys[t.key]) && (
              <div className="video-grid">
                {videoTracks
                  .filter((entry) => !hiddenTrackKeys[entry.key])
                  .map((entry) => (
                    <TrackVideoTile
                      key={entry.key}
                      entry={entry}
                      isSpeaking={speakerIds.has(entry.participantIdentity)}
                      isPinned={pinnedTrackKey === entry.key}
                      isMuted={Boolean(mutedUsers[entry.participantIdentity])}
                      volume={volumes[entry.participantIdentity] ?? 1}
                      onTogglePin={() =>
                        setPinnedTrackKey((prev) => (prev === entry.key ? null : entry.key))
                      }
                      onToggleMute={() => toggleUserMuted(entry.participantIdentity)}
                      onVolumeChange={(vol) => setUserVolume(entry.participantIdentity, vol)}
                      onHide={() => {
                        const match = remoteStreams.find((s) => s.key === entry.key);
                        if (match) {
                          setStreamSubscribed(match, false);
                        } else {
                          setHiddenTrackKeys((prev) => ({ ...prev, [entry.key]: true }));
                        }
                      }}
                    />
                  ))}
              </div>
            )}

            <div className="participant-cards">
              {participants.map((p) => {
                const isLocal = p.isLocal || (selfIdentity !== null && p.identity === selfIdentity);
                const isSpeaking = speakerIds.has(p.identity);
                const isMuted = Boolean(mutedUsers[p.identity]);
                const vol = isMuted ? 0 : (volumes[p.identity] ?? 1);
                return (
                  <div
                    key={p.identity || p.sid}
                    className={`participant-card ${isSpeaking ? 'speaking' : ''}`}
                  >
                    <div className="participant-top">
                      <div className="avatar-circle">
                        {(p.name || p.identity || '?').slice(0, 1).toUpperCase()}
                      </div>
                      <div>
                        <div className="participant-name">
                          {p.name || p.identity}
                          {isLocal ? ' (Tú)' : ''}
                        </div>
                        <div className="participant-state">
                          {p.isMicrophoneEnabled ? 'Micrófono activo' : 'Silenciado'}
                          {isMuted && !isLocal ? ' · Muteado por ti' : ''}
                        </div>
                      </div>
                    </div>

                    {!isLocal && (
                      <div className="participant-volume-bar">
                        <button
                          type="button"
                          className={`icon-btn-sm ${isMuted ? 'is-off' : ''}`}
                          onClick={() => toggleUserMuted(p.identity)}
                          title={isMuted ? 'Desmutear usuario' : 'Mutear usuario localmente'}
                        >
                          {isMuted ? <VolumeX size={14} /> : <Volume2 size={14} />}
                        </button>
                        <label className="volume-slider-row">
                          <span>{Math.round(vol * 100)}%</span>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={vol}
                            onChange={(e) => setUserVolume(p.identity, Number(e.target.value))}
                          />
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <footer className="voice-controls">
            <button
              type="button"
              className={`control-btn ${!micEnabled ? 'off' : ''}`}
              onClick={() => void toggleMic()}
            >
              {micEnabled ? <Mic size={18} /> : <MicOff size={18} />}
              <span>{micEnabled ? 'Silenciar' : 'Activar mic'}</span>
            </button>

            <button
              type="button"
              className={`control-btn ${deafened ? 'off' : ''}`}
              onClick={() => void toggleDeafen()}
            >
              {deafened ? <HeadphoneOff size={18} /> : <Headphones size={18} />}
              <span>{deafened ? 'Quitar ensordecido' : 'Ensordecer'}</span>
            </button>

            <button
              type="button"
              className={`control-btn ${cameraEnabled ? 'active' : ''}`}
              onClick={() => void toggleCamera()}
              disabled={nativeMode}
              title={nativeMode ? 'Cámara web deshabilitada en modo nativo' : undefined}
            >
              {cameraEnabled ? <Video size={18} /> : <VideoOff size={18} />}
              <span>{cameraEnabled ? 'Apagar cámara' : 'Cámara'}</span>
            </button>

            <button
              type="button"
              className={`control-btn ${screenSharing ? 'active' : ''}`}
              onClick={() => void toggleScreenShare()}
            >
              {screenSharing ? <MonitorOff size={18} /> : <MonitorUp size={18} />}
              <span>{screenSharing ? 'Dejar de compartir' : 'Compartir pantalla'}</span>
            </button>

            <button type="button" className="control-btn danger" onClick={onLeave}>
              <PhoneOff size={18} />
              <span>Colgar</span>
            </button>
          </footer>
        </>
      )}
    </section>
  );
}
