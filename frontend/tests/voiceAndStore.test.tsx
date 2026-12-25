import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import { sliderToGain } from '../src/utils/volumeCurve.js';
import { DEFAULT_STREAM_VOLUME, getListeningPrefs } from '../src/utils/listeningPrefs.js';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { VoiceStage } from '../src/components/VoiceStage.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings.js';

const mockRoomConnect = vi.fn().mockResolvedValue(undefined);
const mockRoomDisconnect = vi.fn().mockResolvedValue(undefined);
const mockSetMicEnabled = vi.fn().mockResolvedValue(undefined);
const mockSetCameraEnabled = vi.fn().mockResolvedValue(undefined);
const mockSetScreenShareEnabled = vi.fn().mockResolvedValue(undefined);
const mockCapturedRoomOptions: unknown[] = [];

interface MockRemoteParticipant {
  identity: string;
  name: string;
  sid: string;
  isLocal: false;
  isMicrophoneEnabled: boolean;
  metadata?: string;
  trackPublications: Map<string, unknown>;
}

function makeRemote(identity: string, metadata?: string): MockRemoteParticipant {
  return {
    identity,
    name: identity,
    sid: `sid-${identity}`,
    isLocal: false,
    isMicrophoneEnabled: true,
    ...(metadata ? { metadata } : {}),
    trackPublications: new Map(),
  };
}

const roomFixture = {
  localIdentity: 'alex',
  remotes: [makeRemote('marta')] as MockRemoteParticipant[],
  instances: [] as Array<{ emit: (event: string, ...args: unknown[]) => void }>,
};

const bridgeMocks = vi.hoisted(() => ({
  connect: vi.fn(),
  isConnected: vi.fn(),
  joinRoom: vi.fn(),
  leaveRoom: vi.fn(),
  getStatus: vi.fn(),
  setMicMuted: vi.fn(),
  setDeafened: vi.fn(),
  setParticipantVolume: vi.fn(),
  setVoiceVolume: vi.fn(),
  setInputGain: vi.fn(),
  getInputLevel: vi.fn(),
  setStreamVolume: vi.fn(),
  setHiddenScreenShares: vi.fn(),
  setScreenPreviewVisible: vi.fn(),
  setVoiceLeveling: vi.fn(),
  setParticipantMuted: vi.fn(),
  startScreenShare: vi.fn(),
  stopScreenShare: vi.fn(),
  listDevices: vi.fn(),
  listCaptureSources: vi.fn(),
  setAudioSettings: vi.fn(),
  onEvent: vi.fn(),
}));

const mockPlayVoiceCue = vi.hoisted(() => vi.fn());
const mockParticipantRender = vi.hoisted(() => vi.fn());
const mockStreamRender = vi.hoisted(() => vi.fn());
const mockOverlayPublish = vi.hoisted(() => vi.fn());

vi.mock('../src/components/ParticipantTile.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/ParticipantTile.js')>();
  return {
    ...actual,
    ParticipantTile: (props: import('../src/components/ParticipantTile.js').ParticipantTileProps) => {
      mockParticipantRender(props.participant.identity);
      return <actual.ParticipantTile {...props} />;
    },
  };
});

vi.mock('../src/components/StreamFrame.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/StreamFrame.js')>();
  const { forwardRef } = await import('react');
  return {
    ...actual,
    StreamFrame: forwardRef<HTMLDivElement, import('../src/components/StreamFrame.js').StreamFrameProps>((props, ref) => {
      mockStreamRender(props.className);
      return <actual.StreamFrame {...props} ref={ref} />;
    }),
  };
});

vi.mock('../src/overlay/feed.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/overlay/feed.js')>();
  return {
    ...actual,
    publishOverlayTopic: (topic: string, data: unknown) => {
      mockOverlayPublish(topic, data);
      actual.publishOverlayTopic(topic, data);
    },
  };
});

vi.mock('../src/utils/nativeBridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/nativeBridge.js')>();
  return { ...actual, nativeBridge: bridgeMocks };
});

vi.mock('../src/utils/soundEffects.js', () => ({
  playVoiceCue: mockPlayVoiceCue,
}));

function resetBridgeMocks(available: boolean) {
  for (const fn of Object.values(bridgeMocks)) fn.mockReset();
  bridgeMocks.connect.mockResolvedValue(available);
  bridgeMocks.isConnected.mockReturnValue(available);
  bridgeMocks.joinRoom.mockResolvedValue({ ok: true });
  bridgeMocks.leaveRoom.mockResolvedValue({ ok: true });
  bridgeMocks.getStatus.mockResolvedValue({ connected: true, mic_muted: false, deafened: false });
  bridgeMocks.setMicMuted.mockResolvedValue({ ok: true });
  bridgeMocks.setDeafened.mockResolvedValue({ ok: true });
  bridgeMocks.setParticipantVolume.mockResolvedValue({ ok: true });
  bridgeMocks.setVoiceVolume.mockResolvedValue({ ok: true });
  bridgeMocks.setInputGain.mockResolvedValue({ ok: true });
  bridgeMocks.getInputLevel.mockResolvedValue(0);
  bridgeMocks.setStreamVolume.mockResolvedValue({ ok: true });
  bridgeMocks.setHiddenScreenShares.mockResolvedValue({ ok: true });
  bridgeMocks.setScreenPreviewVisible.mockResolvedValue({ ok: true });
  bridgeMocks.setVoiceLeveling.mockResolvedValue({ ok: true });
  bridgeMocks.setParticipantMuted.mockResolvedValue({ ok: true });
  bridgeMocks.startScreenShare.mockResolvedValue({ ok: true });
  bridgeMocks.stopScreenShare.mockResolvedValue({ ok: true });
  bridgeMocks.listDevices.mockResolvedValue({ inputs: [], outputs: [] });
  bridgeMocks.listCaptureSources.mockResolvedValue([]);
  bridgeMocks.setAudioSettings.mockResolvedValue({ ok: true });
  bridgeMocks.onEvent.mockReturnValue(() => undefined);
}

vi.mock('livekit-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('livekit-client')>();
  class MockRoom {
    localParticipant = {
      identity: roomFixture.localIdentity,
      name: roomFixture.localIdentity,
      sid: 'local-sid',
      isLocal: true,
      isMicrophoneEnabled: true,
      isCameraEnabled: false,
      isScreenShareEnabled: false,
      trackPublications: new Map(),
      setMicrophoneEnabled: async (enabled: boolean) => {
        this.localParticipant.isMicrophoneEnabled = enabled;
        return mockSetMicEnabled(enabled);
      },
      setCameraEnabled: async (enabled: boolean) => {
        this.localParticipant.isCameraEnabled = enabled;
        return mockSetCameraEnabled(enabled);
      },
      setScreenShareEnabled: async (enabled: boolean, opts?: unknown, publishOpts?: unknown) => {
        this.localParticipant.isScreenShareEnabled = enabled;
        return mockSetScreenShareEnabled(enabled, opts, publishOpts);
      },
    };
    remoteParticipants = new Map(roomFixture.remotes.map((p) => [p.identity, p]));
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(opts?: unknown) {
      mockCapturedRoomOptions.push(opts);
      roomFixture.instances.push(this);
    }

    emit(event: string, ...args: unknown[]) {
      for (const fn of this.handlers.get(event) ?? []) fn(...args);
    }

    on(event: string, fn: (...args: unknown[]) => void) {
      const list = this.handlers.get(event) ?? [];
      list.push(fn);
      this.handlers.set(event, list);
      return this;
    }

    async connect(url: string, token: string, opts?: unknown) {
      if (opts !== undefined) {
        await mockRoomConnect(url, token, opts);
      } else {
        await mockRoomConnect(url, token);
      }
      for (const fn of this.handlers.get(actual.RoomEvent.ConnectionStateChanged) ?? []) {
        fn(actual.ConnectionState.Connected);
      }
    }

    async disconnect() {
      await mockRoomDisconnect();
    }
  }

  return {
    ...actual,
    Room: MockRoom,
  };
});

function StoreHarness() {
  const store = useRoomStore();
  return (
    <div>
      <div data-testid="user">{store.user ? store.user.username : 'none'}</div>
      <div data-testid="ws-status">{store.wsStatus}</div>
      <div data-testid="auth-err">{store.authError ?? ''}</div>
      <div data-testid="voice-id">{store.activeVoiceChannelId ?? 'none'}</div>
      <div data-testid="playlist-err">{store.playlistError ?? ''}</div>
      <button type="button" onClick={() => store.joinVoiceChannel(2)}>
        join-voice
      </button>
      <button type="button" onClick={() => store.leaveVoiceChannel()}>
        leave-voice
      </button>
      <button type="button" onClick={() => store.removePlaylistItem(99)}>
        remove-item
      </button>
    </div>
  );
}

describe('VoiceStage and useRoomStore integration', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
    mockRoomConnect.mockClear();
    mockRoomDisconnect.mockClear();
    mockSetMicEnabled.mockClear();
    mockSetScreenShareEnabled.mockClear();
    mockSetCameraEnabled.mockClear();
    mockPlayVoiceCue.mockClear();
    mockParticipantRender.mockClear();
    mockStreamRender.mockClear();
    mockOverlayPublish.mockClear();
    mockCapturedRoomOptions.length = 0;
    roomFixture.localIdentity = 'alex';
    roomFixture.remotes = [makeRemote('marta')];
    roomFixture.instances.length = 0;
    resetBridgeMocks(false);
  });

  it('VoiceStage stays connected when toggling compact dock mode and supports screen share audio & volume sliders', async () => {
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-jwt',
      url: '/livekit',
    });

    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    const onExpand = vi.fn();
    const onLeave = vi.fn();

    const { rerender } = render(
      <VoiceStage channel={channel} compact={false} onExpand={onExpand} onLeave={onLeave} />,
    );

    await waitFor(() => {
      expect(mockRoomConnect).toHaveBeenCalledTimes(1);
    });

    // Browser fallback: no viewer token requested, mic published by the WebView
    expect(api.getLiveKitToken).toHaveBeenCalledWith(2);
    expect(mockRoomConnect).toHaveBeenCalledWith(expect.stringMatching(/\/livekit$/), 'lk-jwt');
    await waitFor(() => expect(mockSetMicEnabled).toHaveBeenCalledWith(true));
    expect(bridgeMocks.joinRoom).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /cámara/i })).not.toBeDisabled();

    expect(mockCapturedRoomOptions[0]).toMatchObject({
      dynacast: true,
      adaptiveStream: true,
      publishDefaults: expect.objectContaining({
        simulcast: true,
      }),
    });

    // Per-participant volume slider goes up to 200 % (boost zone, real gain + limiter)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Opciones de/ }))[0]);
    const slider = await screen.findByRole('slider');
    expect(slider).toHaveAttribute('max', '2');
    fireEvent.change(slider, { target: { value: '1.5' } });
    expect(slider).toHaveAttribute('aria-valuetext', '150% (amplificado)');
    expect(getListeningPrefs().participants).toEqual({ marta: 1.5 });

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    // Opening the menu does not request the screen yet; only confirming does.
    expect(mockSetScreenShareEnabled).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Calidad de transmisión de pantalla'), {
      target: { value: '1080p60' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    const { VideoPresets } = await import('livekit-client');
    await waitFor(() => {
      expect(mockSetScreenShareEnabled).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          // jsdom has no restrictOwnAudio: echo cancellation stays on so the call never echoes.
          audio: expect.objectContaining({ echoCancellation: true, noiseSuppression: false, autoGainControl: false }),
          contentHint: 'motion',
          resolution: { width: 1920, height: 1080, frameRate: 60 },
        }),
        expect.objectContaining({
          dtx: false,
          red: false,
          forceStereo: true,
          screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 60 },
          degradationPreference: 'maintain-framerate',
          screenShareSimulcastLayers: [VideoPresets.h360, VideoPresets.h720],
        }),
      );
    });

    // Switching to compact dock mode must NOT disconnect the Room
    rerender(
      <VoiceStage channel={channel} compact={true} onExpand={onExpand} onLeave={onLeave} />,
    );
    expect(mockRoomDisconnect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /ver sala/i })).toBeInTheDocument();
  });

  it('updates only the affected participant and video tile, ignoring duplicate native speaker sets', async () => {
    const { Track, RoomEvent } = await import('livekit-client');
    resetBridgeMocks(true);
    roomFixture.localIdentity = 'user-1-viewer';
    const self = makeRemote('user-1');
    const marta = makeRemote('marta');
    const leo = makeRemote('leo');
    const makePub = (id: string) => ({
      kind: Track.Kind.Video,
      source: Track.Source.ScreenShare,
      trackSid: id,
      isMuted: false,
      isSubscribed: true,
      isDesired: true,
      track: { attach: vi.fn(), detach: vi.fn() },
      setSubscribed: vi.fn(),
    });
    const martaPub = makePub('marta-screen');
    const leoPub = makePub('leo-screen');
    marta.trackPublications.set(martaPub.trackSid, martaPub);
    leo.trackPublications.set(leoPub.trackSid, leoPub);
    roomFixture.remotes = [self, marta, leo];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({ token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer' });

    const { container } = render(<VoiceStage channel={{ id: 2, name: 'Sala', type: 'voice' }} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    await waitFor(() => expect(container.querySelectorAll('.video-tile')).toHaveLength(2));
    const martaCard = screen.getByRole('button', { name: 'Opciones de marta' }).closest('.participant-tile')!;
    const leoCard = screen.getByRole('button', { name: 'Opciones de leo' }).closest('.participant-tile')!;
    const emitNative = bridgeMocks.onEvent.mock.calls[0]![0];
    const room = roomFixture.instances[0]!;
    const speak = (speaker_ids: string[]) => act(() => emitNative({ event: 'active_speakers_changed', data: { speaker_ids } }));
    const clearRenders = () => {
      mockParticipantRender.mockClear();
      mockStreamRender.mockClear();
      mockOverlayPublish.mockClear();
    };

    clearRenders();
    speak(['marta']);
    expect(martaCard).toHaveClass('speaking');
    expect(leoCard).not.toHaveClass('speaking');
    expect(mockParticipantRender.mock.calls).toEqual([['marta']]);
    expect(mockStreamRender).toHaveBeenCalledTimes(1);

    clearRenders();
    speak(['marta', 'leo']);
    expect(martaCard).toHaveClass('speaking');
    expect(leoCard).toHaveClass('speaking');
    expect(mockParticipantRender.mock.calls).toEqual([['leo']]);
    expect(mockStreamRender).toHaveBeenCalledTimes(1);

    clearRenders();
    speak(['leo', 'marta', 'leo', 'user-1-viewer']);
    act(() => room.emit(RoomEvent.ActiveSpeakersChanged, []));
    act(() => room.emit(RoomEvent.ParticipantNameChanged, marta)); // identical room snapshot
    expect(mockParticipantRender).not.toHaveBeenCalled();
    expect(mockStreamRender).not.toHaveBeenCalled();
    expect(mockOverlayPublish).not.toHaveBeenCalled();
    expect(martaCard).toHaveClass('speaking');
    expect(leoCard).toHaveClass('speaking');

    // One speaker stops; the other keeps the indicator without waiting for a new utterance.
    speak(['leo']);
    expect(martaCard).not.toHaveClass('speaking');
    expect(leoCard).toHaveClass('speaking');

    // The SDK mutates participant and publication objects in place: those changes must still reach the UI.
    clearRenders();
    marta.isMicrophoneEnabled = false;
    act(() => room.emit(RoomEvent.TrackMuted, martaPub, marta));
    expect(within(martaCard as HTMLElement).getByRole('img', { name: 'Micrófono silenciado' })).toBeInTheDocument();
    expect(mockParticipantRender.mock.calls).toEqual([['marta']]);
    expect(mockStreamRender).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Opciones de marta' }));
    clearRenders();
    fireEvent.click(within(martaCard as HTMLElement).getByRole('button', { name: 'Silenciar localmente' }));
    expect(bridgeMocks.setParticipantMuted).toHaveBeenCalledWith('marta', true);
    expect(mockParticipantRender.mock.calls).toEqual([['marta']]);
    expect(mockStreamRender).not.toHaveBeenCalled(); // stream audio is controlled separately

    const previousTrack = martaPub.track;
    const replacementTrack = { attach: vi.fn(), detach: vi.fn() };
    martaPub.track = replacementTrack;
    act(() => room.emit(RoomEvent.TrackSubscribed, replacementTrack, martaPub, marta));
    expect(previousTrack.detach).toHaveBeenCalledTimes(1);
    expect(replacementTrack.attach).toHaveBeenCalledTimes(1);
    expect(leoPub.track.detach).not.toHaveBeenCalled();
    expect(mockRoomConnect).toHaveBeenCalledTimes(1);
    expect(mockRoomDisconnect).not.toHaveBeenCalled();
    expect(bridgeMocks.stopScreenShare).not.toHaveBeenCalled();
  });

  it('VoiceStage delegates audio/screen share to the native bridge and renders with the viewer token', async () => {
    resetBridgeMocks(true);
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [
      makeRemote('user-1'),
      makeRemote('user-2'),
      makeRemote('user-3-viewer'),
      makeRemote('ghost', '{"isViewer":true}'),
    ];
    const tokenSpy = vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    const { unmount } = render(
      <VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />,
    );

    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    expect(tokenSpy).toHaveBeenCalledWith(2, true);
    const expectedUrl = `ws://${window.location.host}/livekit`;
    expect(bridgeMocks.joinRoom).toHaveBeenCalledWith(expectedUrl, 'lk-main');
    expect(mockRoomConnect).toHaveBeenCalledWith(expectedUrl, 'lk-viewer', { autoSubscribe: false });
    expect(mockSetMicEnabled).not.toHaveBeenCalled();

    // Viewer participants are hidden; the native participant is shown as "you"
    expect(await screen.findByText('user-1 (Tú)')).toBeInTheDocument();
    expect(screen.getByText('user-2')).toBeInTheDocument();
    expect(screen.queryByText(/user-3-viewer/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ghost/)).not.toBeInTheDocument();
    // Only user-2 gets a volume slider (not self, not viewers)
    expect(screen.getAllByRole('button', { name: /^Opciones de/ })).toHaveLength(1);

    const remoteCard = screen.getByText('user-2').closest('.participant-tile');
    const emitNative = bridgeMocks.onEvent.mock.calls[0]![0];
    act(() => emitNative({ event: 'active_speakers_changed', data: { speaker_ids: ['user-2'] } }));
    expect(remoteCard).toHaveClass('speaking');
    act(() => roomFixture.instances[0]!.emit('activeSpeakersChanged', []));
    expect(remoteCard).toHaveClass('speaking');
    act(() => emitNative({ event: 'active_speakers_changed', data: { speaker_ids: [] } }));
    act(() => roomFixture.instances[0]!.emit('activeSpeakersChanged', [makeRemote('user-2')]));
    expect(remoteCard).not.toHaveClass('speaking');

    // Viewer joins/leaves never play peer cues; real peers do
    const room = roomFixture.instances[0]!;
    act(() => {
      room.emit('participantConnected', makeRemote('user-9-viewer'));
      room.emit('participantConnected', makeRemote('spy', '{"isViewer":true}'));
      room.emit('participantDisconnected', makeRemote('user-9-viewer'));
    });
    expect(mockPlayVoiceCue).not.toHaveBeenCalledWith('peerJoin');
    expect(mockPlayVoiceCue).not.toHaveBeenCalledWith('peerLeave');
    act(() => {
      room.emit('participantConnected', makeRemote('user-4'));
    });
    expect(mockPlayVoiceCue).toHaveBeenCalledWith('peerJoin');

    // Camera disabled in native mode
    const cameraBtn = screen.getByRole('button', { name: /cámara/i });
    expect(cameraBtn).toBeDisabled();
    expect(cameraBtn).toHaveAttribute('title', 'Cámara web deshabilitada en modo nativo');

    // Mic / deafen / screen share / per-user volume go to the native bridge
    fireEvent.click(screen.getByRole('button', { name: /^silenciar$/i }));
    await waitFor(() => expect(bridgeMocks.setMicMuted).toHaveBeenCalledWith(true));

    fireEvent.click(screen.getByRole('button', { name: /^ensordecer$/i }));
    await waitFor(() => expect(bridgeMocks.setDeafened).toHaveBeenCalledWith(true));

    // Game mode favours framerate; with a working viewer session the preview comes from the
    // SFU, so the engine skips the still preview frames.
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByLabelText(/Modo juego/));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    await waitFor(() =>
      expect(bridgeMocks.startScreenShare).toHaveBeenCalledWith({
        fps: 30,
        width: 1280,
        height: 720,
        bitrate_bps: 2_500_000,
        include_system_audio: true,
        content_hint: 'motion',
        preview_frames: false,
      }),
    );
    // Settings are locked while sharing: the menu is gone.
    expect(screen.queryByLabelText(/Modo juego/)).not.toBeInTheDocument();
    expect(mockSetScreenShareEnabled).not.toHaveBeenCalled();
    // Footer toggle + the local broadcast tile's quick stop button.
    expect(await screen.findAllByRole('button', { name: /dejar de compartir/i })).toHaveLength(2);
    expect(screen.getByText('Tu transmisión · Pantalla (Motor nativo)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Opciones de/ }));
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.5' } });
    expect(bridgeMocks.setParticipantVolume).toHaveBeenCalledWith('user-2', sliderToGain(0.5));
    fireEvent.click(screen.getByRole('button', { name: /Silenciar localmente/ }));
    expect(bridgeMocks.setParticipantMuted).toHaveBeenCalledWith('user-2', true);
    // Stream audio volume goes to the native mixer on its own, apart from the voice.
    await waitFor(() =>
      expect(bridgeMocks.setStreamVolume).toHaveBeenCalledWith('user-2', sliderToGain(DEFAULT_STREAM_VOLUME)),
    );
    expect(bridgeMocks.setVoiceVolume).toHaveBeenCalledWith(1);
    expect(bridgeMocks.setInputGain).toHaveBeenCalledWith(1);

    // Audio settings are forwarded to the native engine
    await waitFor(() => expect(bridgeMocks.setAudioSettings).toHaveBeenCalled());

    unmount();
    expect(bridgeMocks.leaveRoom).toHaveBeenCalled();
  });

  it('VoiceStage builds participant cards from the native roster when the WebView lacks WebRTC', async () => {
    resetBridgeMocks(true);
    let bridgeHandler: ((ev: { event: string; data?: Record<string, unknown> }) => void) | null =
      null;
    bridgeMocks.onEvent.mockImplementation((cb: typeof bridgeHandler) => {
      bridgeHandler = cb;
      return () => undefined;
    });
    const alex = { identity: 'user-1', name: 'Alex', is_local: true, mic_muted: false, screen_sharing: false };
    const marta = { identity: 'user-2', name: 'Marta', is_local: false, mic_muted: false, screen_sharing: false };
    bridgeMocks.getStatus.mockResolvedValue({
      connected: true,
      mic_muted: false,
      deafened: false,
      screen_sharing: false,
      local_identity: 'user-1',
      participants: [alex, marta],
    });
    // WebKitGTK without WebRTC: the viewer room can't connect.
    mockRoomConnect.mockRejectedValueOnce(new Error('RTCPeerConnection is not defined'));
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    expect(await screen.findByText(/solo-audio/i)).toBeInTheDocument();
    expect(await screen.findByText('Alex (Tú)')).toBeInTheDocument();
    expect(screen.getByText('Marta')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Opciones de/ })).toHaveLength(1);
    expect(bridgeHandler).not.toBeNull();

    // Live roster updates from the native engine (viewer sessions ignored).
    act(() => {
      bridgeHandler!({
        event: 'participants_changed',
        data: {
          participants: [
            alex,
            { ...marta, mic_muted: true },
            { identity: 'user-3', name: 'Leo', is_local: false, mic_muted: false, screen_sharing: true },
            { identity: 'user-3-viewer', name: 'Leo', is_local: false, mic_muted: true, screen_sharing: false },
          ],
        },
      });
    });
    const card = (text: string) => screen.getByText(text).closest('.participant-tile') as HTMLElement;
    expect(within(card('Leo')).getByRole('img', { name: 'Transmitiendo' })).toBeInTheDocument();
    expect(within(card('Marta')).getByRole('img', { name: 'Micrófono silenciado' })).toBeInTheDocument();
    expect(screen.getAllByText(/^Leo/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Opciones de/ })).toHaveLength(2);

    // Speaking indicators come from native active-speaker events.
    act(() => {
      bridgeHandler!({ event: 'active_speakers_changed', data: { speaker_ids: ['user-2', 'user-1'] } });
    });
    expect(card('Marta')).toHaveClass('speaking');
    expect(card('Alex (Tú)')).toHaveClass('speaking');
    expect(card('Leo')).not.toHaveClass('speaking');

    // Per-user volume / mute go to the native mixer.
    fireEvent.click(screen.getByRole('button', { name: 'Opciones de Marta' }));
    fireEvent.change(screen.getByLabelText('Volumen de Marta'), { target: { value: '0.3' } });
    expect(bridgeMocks.setParticipantVolume).toHaveBeenCalledWith('user-2', sliderToGain(0.3));
    fireEvent.click(screen.getByRole('button', { name: 'Opciones de Marta' }));
    fireEvent.click(screen.getByRole('button', { name: 'Opciones de Leo' }));
    fireEvent.click(screen.getByRole('button', { name: /Silenciar localmente/ }));
    expect(bridgeMocks.setParticipantMuted).toHaveBeenCalledWith('user-3', true);
    expect(within(card('Leo')).getByRole('img', { name: 'Silenciado por ti' })).toBeInTheDocument();

    // Own native broadcast is shown as a local tile with a quick stop button.
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    expect(await screen.findByText('Tu transmisión · Pantalla (Motor nativo)')).toBeInTheDocument();
    expect(screen.getByText(/720p · 30 fps · 2\.5 Mbps/)).toBeInTheDocument();
    // Without WebRTC in the WebView the engine must keep sending still preview frames.
    expect(bridgeMocks.startScreenShare).toHaveBeenCalledWith(
      expect.objectContaining({ content_hint: 'detail', preview_frames: true }),
    );
    expect(screen.getByText('Audio del sistema')).toBeInTheDocument();
    expect(within(card('Alex (Tú)')).getByRole('img', { name: 'Transmitiendo' })).toBeInTheDocument();

    // Native engine preview frames render inside the local broadcast tile.
    act(() => {
      bridgeHandler!({
        event: 'screen_preview_frame',
        data: { width: 320, height: 180, data_url: 'data:image/bmp;base64,Qk0=' },
      });
    });
    const previewImg = screen.getByAltText('Vista previa de tu transmisión');
    expect(previewImg).toHaveAttribute('src', 'data:image/bmp;base64,Qk0=');

    act(() => {
      bridgeHandler!({
        event: 'error',
        data: { message: 'System audio unavailable, sharing video only: no monitor' },
      });
    });
    expect(screen.getByText('Sin audio del sistema')).toBeInTheDocument();

    const tile = screen.getByRole('status', { name: /tu transmisión/i });
    fireEvent.click(within(tile).getByRole('button', { name: /dejar de compartir/i }));
    await waitFor(() => expect(bridgeMocks.stopScreenShare).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByText('Tu transmisión · Pantalla (Motor nativo)')).not.toBeInTheDocument(),
    );
  });

  it('VoiceStage previews your native screen share from the SFU low layer inside the broadcast tile', async () => {
    const { Track, VideoQuality } = await import('livekit-client');
    resetBridgeMocks(true);
    bridgeMocks.onEvent.mockImplementation(() => () => undefined);
    const attach = vi.fn();
    const detach = vi.fn();
    const setVideoQuality = vi.fn();
    const audioSetSubscribed = vi.fn();
    const self = makeRemote('user-1');
    self.trackPublications.set('TR_screen', {
      kind: Track.Kind.Video,
      source: Track.Source.ScreenShare,
      trackSid: 'TR_screen',
      isMuted: false,
      isSubscribed: true,
      track: { attach, detach },
      setVideoQuality,
      setSubscribed: vi.fn(),
    });
    self.trackPublications.set('TR_screen_audio', {
      kind: Track.Kind.Audio,
      source: Track.Source.ScreenShareAudio,
      trackSid: 'TR_screen_audio',
      isMuted: false,
      isSubscribed: true,
      track: { attach: vi.fn(), detach: vi.fn() },
      setSubscribed: audioSetSubscribed,
    });
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [self, makeRemote('user-2')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(mockRoomConnect).toHaveBeenCalledWith(expect.any(String), 'lk-viewer', {
        autoSubscribe: false,
      }),
    );

    // Own screen share is capped to the low simulcast layer; its audio is never downloaded.
    await waitFor(() => expect(setVideoQuality).toHaveBeenCalledWith(VideoQuality.LOW));
    expect(audioSetSubscribed).toHaveBeenCalledWith(false);
    // It is not rendered as a separate remote-style tile.
    expect(screen.queryByText(/\(Tú\) · Pantalla/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    const tile = await screen.findByRole('status', { name: /tu transmisión/i });
    const video = within(tile).getByLabelText('Vista previa de tu transmisión');
    expect(video.tagName).toBe('VIDEO');
    expect(attach).toHaveBeenCalledWith(video);
    expect(within(tile).getByRole('button', { name: /dejar de compartir/i })).toBeInTheDocument();
    expect(tile).toHaveClass('has-preview');
  });

  it('VoiceStage viewer connects with autoSubscribe false, subscribes only to video, and keeps closed streams unsubscribed', async () => {
    const { Track, VideoQuality } = await import('livekit-client');
    resetBridgeMocks(true);
    bridgeMocks.onEvent.mockImplementation(() => () => undefined);
    let onVisibility!: (payload: { visible: boolean }) => void;
    vi.stubGlobal('discord2Desktop', {
      isDesktop: true,
      platform: 'win32',
      getWindowVisibility: async () => ({ visible: true }),
      onWindowVisibility: (cb: typeof onVisibility) => { onVisibility = cb; return () => undefined; },
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });

    const makeMockPub = (kind: string, source: string, trackSid: string) => {
      const pub = {
        kind,
        source,
        trackSid,
        isMuted: false,
        isSubscribed: false,
        isDesired: false,
        track: undefined as { attach: ReturnType<typeof vi.fn>; detach: ReturnType<typeof vi.fn> } | undefined,
        setVideoQuality: vi.fn(),
        setSubscribed: vi.fn((sub: boolean) => {
          pub.isDesired = sub;
          pub.isSubscribed = sub;
          pub.track = sub ? { attach: vi.fn(), detach: vi.fn() } : undefined;
        }),
      };
      return pub;
    };

    const self = makeRemote('user-1');
    const selfScreenPub = makeMockPub(Track.Kind.Video, Track.Source.ScreenShare, 'TR_self_screen');
    const selfAudioPub = makeMockPub(Track.Kind.Audio, Track.Source.Microphone, 'TR_self_audio');
    self.trackPublications.set('TR_self_screen', selfScreenPub);
    self.trackPublications.set('TR_self_audio', selfAudioPub);

    const peer = makeRemote('user-2');
    const peerScreenPub = makeMockPub(Track.Kind.Video, Track.Source.ScreenShare, 'TR_peer_screen');
    const peerAudioPub = makeMockPub(Track.Kind.Audio, Track.Source.Microphone, 'TR_peer_audio');
    peer.trackPublications.set('TR_peer_screen', peerScreenPub);
    peer.trackPublications.set('TR_peer_audio', peerAudioPub);

    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [self, peer];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(mockRoomConnect).toHaveBeenCalledWith(expect.any(String), 'lk-viewer', {
        autoSubscribe: false,
      }),
    );

    // Viewer explicitly subscribes to video tracks (peer + own preview) and never subscribes to audio.
    expect(peerScreenPub.setSubscribed).toHaveBeenCalledWith(true);
    expect(selfScreenPub.setSubscribed).toHaveBeenCalledWith(true);
    expect(selfScreenPub.setVideoQuality).toHaveBeenCalledWith(VideoQuality.LOW);
    expect(selfScreenPub.setSubscribed.mock.invocationCallOrder[0]!).toBeLessThan(
      selfScreenPub.setVideoQuality.mock.invocationCallOrder[0]!,
    );
    expect(peerAudioPub.setSubscribed).not.toHaveBeenCalled();
    expect(selfAudioPub.setSubscribed).not.toHaveBeenCalled();

    // Closing the remote stream unsubscribes it and subsequent room updates must not re-subscribe it.
    peerScreenPub.setSubscribed.mockClear();
    const closeBtn = await screen.findByTitle('Cerrar transmisión (dejar de recibirla)');
    fireEvent.click(closeBtn);
    expect(peerScreenPub.setSubscribed).toHaveBeenCalledWith(false);

    peerScreenPub.setSubscribed.mockClear();
    act(() => {
      roomFixture.instances[0]!.emit('participantConnected', makeRemote('user-3'));
    });
    expect(peerScreenPub.setSubscribed).not.toHaveBeenCalled();

    // Restoring the window must not reopen a stream that the viewer closed manually.
    act(() => onVisibility({ visible: false }));
    act(() => onVisibility({ visible: true }));
    expect(peerScreenPub.isDesired).toBe(false);

    // Re-opening the stream explicitly subscribes again.
    fireEvent.click(screen.getByTitle('Ver esta transmisión'));
    expect(peerScreenPub.setSubscribed).toHaveBeenCalledWith(true);

    // Minimize with both streams visible, without changing native audio/mute/share state.
    bridgeMocks.setHiddenScreenShares.mockClear();
    act(() => onVisibility({ visible: false }));
    expect(peerScreenPub.isDesired).toBe(false);
    expect(selfScreenPub.isDesired).toBe(false);
    expect(bridgeMocks.setScreenPreviewVisible).toHaveBeenLastCalledWith(false);
    expect(bridgeMocks.setHiddenScreenShares).not.toHaveBeenCalled();
    expect(bridgeMocks.stopScreenShare).not.toHaveBeenCalled();
    expect(bridgeMocks.setMicMuted).not.toHaveBeenCalled();
    act(() => onVisibility({ visible: true }));
    expect(peerScreenPub.isDesired).toBe(true);
    expect(selfScreenPub.isDesired).toBe(true);
    expect(bridgeMocks.setScreenPreviewVisible).toHaveBeenLastCalledWith(true);
    expect(mockRoomConnect).toHaveBeenCalledTimes(1);
  });

  it('Windows browser fallback pauses only incoming video in the dock, including new tracks', async () => {
    const { Track } = await import('livekit-client');
    vi.stubGlobal('discord2Desktop', { isDesktop: true, platform: 'win32' });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const makePub = (kind: string, source: string, trackSid: string) => {
      const pub = {
        kind, source, trackSid, isMuted: false, isSubscribed: true, isDesired: true,
        track: { attach: vi.fn(), detach: vi.fn() },
        setSubscribed: vi.fn((sub: boolean) => { pub.isDesired = sub; pub.isSubscribed = sub; }),
      };
      return pub;
    };
    const peer = makeRemote('marta');
    const video = makePub(Track.Kind.Video, Track.Source.ScreenShare, 'screen');
    const audio = makePub(Track.Kind.Audio, Track.Source.ScreenShareAudio, 'audio');
    const mic = makePub(Track.Kind.Audio, Track.Source.Microphone, 'mic');
    peer.trackPublications.set('screen', video);
    peer.trackPublications.set('audio', audio);
    peer.trackPublications.set('mic', mic);
    roomFixture.remotes = [peer];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({ token: 'lk-main', url: '/livekit' });
    const props = { channel: { id: 2, name: 'Sala', type: 'voice' as const }, onExpand: vi.fn(), onLeave: vi.fn() };
    const { rerender } = render(<VoiceStage {...props} compact={false} />);
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    rerender(<VoiceStage {...props} compact />);
    expect(video.isDesired).toBe(false);
    expect(audio.setSubscribed).not.toHaveBeenCalled();
    expect(mic.setSubscribed).not.toHaveBeenCalled();

    const camera = makePub(Track.Kind.Video, Track.Source.Camera, 'camera');
    peer.trackPublications.set('camera', camera);
    act(() => roomFixture.instances[0]!.emit('trackPublished', camera, peer));
    expect(camera.isDesired).toBe(false);
    rerender(<VoiceStage {...props} compact={false} />);
    expect(video.isDesired).toBe(true);
    expect(camera.isDesired).toBe(true);
    expect(audio.setSubscribed).not.toHaveBeenCalled();
    expect(mic.setSubscribed).not.toHaveBeenCalled();
    expect(mockRoomConnect).toHaveBeenCalledTimes(1);
    expect(mockRoomDisconnect).not.toHaveBeenCalled();
  });

  it('VoiceStage rejoins on its own after losing the native bridge (A2)', async () => {
    resetBridgeMocks(true);
    let bridgeHandler: ((ev: { event: string; data?: Record<string, unknown> }) => void) | null =
      null;
    bridgeMocks.onEvent.mockImplementation((cb: typeof bridgeHandler) => {
      bridgeHandler = cb;
      return () => undefined;
    });
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    expect(bridgeHandler).not.toBeNull();

    act(() => {
      bridgeHandler!({ event: 'bridge_disconnected' });
    });
    expect(screen.getByText('Reconectando la voz...')).toBeInTheDocument();
    // After the first wait (1 s) it asks for a fresh token and joins again.
    await waitFor(() => expect(api.getLiveKitToken).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await waitFor(() => expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(2));
  });

  it('VoiceStage on Linux (no native sources) starts sharing without asking the shell for thumbnails', async () => {
    resetBridgeMocks(true);
    bridgeMocks.listCaptureSources.mockResolvedValue([]);
    const getCaptureThumbnails = vi.fn().mockResolvedValue([]);
    (window as unknown as { discord2Desktop?: unknown }).discord2Desktop = {
      isDesktop: true,
      platform: 'linux',
      getCaptureThumbnails,
    };
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    try {
      render(
        <VoiceStage
          channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
          compact={false}
          onExpand={vi.fn()}
          onLeave={vi.fn()}
        />,
      );
      await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
      fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));

      // The xdg-desktop-portal dialog opened by the native client is the only picker.
      await waitFor(() => expect(bridgeMocks.startScreenShare).toHaveBeenCalledTimes(1));
      expect(getCaptureThumbnails).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: /elige qué compartir/i })).not.toBeInTheDocument();
    } finally {
      delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
    }
  });

  it.each([
    { audio_active: true },
    { audio_active: false },
    { ok: true },
  ])('VoiceStage requests isolated window audio without system fallback (%j)', async (response) => {
    resetBridgeMocks(true);
    vi.stubGlobal('discord2Desktop', { isDesktop: true, platform: 'win32' });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    bridgeMocks.listCaptureSources.mockResolvedValue([
      { id: 'display:1', title: 'Monitor 1', kind: 'display' },
      { id: 'window:4242', title: 'Juego X', kind: 'window' },
    ]);
    bridgeMocks.startScreenShare.mockResolvedValue(response);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    const picker = await screen.findByRole('dialog', { name: /elige qué compartir/i });
    expect(within(picker).queryByRole('option', { name: /solo audio de esta aplicación/i })).toBeNull();
    fireEvent.click(within(picker).getByRole('radio', { name: /juego x/i }));
    fireEvent.change(within(picker).getByLabelText('Audio de la transmisión'), {
      target: { value: 'application' },
    });
    fireEvent.click(within(picker).getByRole('button', { name: /^compartir$/i }));
    const tile = await screen.findByRole('status', { name: /tu transmisión/i });
    expect(bridgeMocks.startScreenShare).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.startScreenShare).toHaveBeenCalledWith(expect.objectContaining({
      source_id: 'window:4242',
      include_application_audio: true,
      include_system_audio: false,
    }));
    if (response.audio_active) {
      expect(tile).toHaveTextContent('Audio de la aplicación');
      const emit = bridgeMocks.onEvent.mock.calls[0]![0];
      act(() => emit({ event: 'application_audio_unavailable' }));
    }
    expect(await screen.findByRole('alert')).toHaveTextContent('sigue con solo video');
    expect(tile).toHaveTextContent('Sin audio de la aplicación');
    expect(bridgeMocks.startScreenShare).toHaveBeenCalledTimes(1);
  });

  it('VoiceStage opens the Windows source picker when listCaptureSources returns targets and passes source_id', async () => {
    resetBridgeMocks(true);
    bridgeMocks.listCaptureSources.mockResolvedValue([
      { id: 'display:1', title: 'Monitor 1', kind: 'display' },
      { id: 'window:4242', title: 'Juego X', kind: 'window' },
    ]);
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });

    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));

    // Confirming options in ScreenShareMenu opens the source picker instead of starting immediately.
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));

    const picker = await screen.findByRole('dialog', { name: /elige qué compartir/i });
    expect(bridgeMocks.listCaptureSources).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.startScreenShare).not.toHaveBeenCalled();

    // Cancelling does not start screen share.
    fireEvent.click(within(picker).getByRole('button', { name: /cancelar/i }));
    expect(screen.queryByRole('dialog', { name: /elige qué compartir/i })).not.toBeInTheDocument();
    expect(bridgeMocks.startScreenShare).not.toHaveBeenCalled();

    // Reopening and picking a specific window passes its source_id.
    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    const picker2 = await screen.findByRole('dialog', { name: /elige qué compartir/i });
    fireEvent.click(within(picker2).getByRole('radio', { name: /juego x/i }));
    fireEvent.click(within(picker2).getByRole('button', { name: /^compartir$/i }));

    await waitFor(() =>
      expect(bridgeMocks.startScreenShare).toHaveBeenCalledWith(
        expect.objectContaining({
          source_id: 'window:4242',
        }),
      ),
    );
    expect(screen.queryByRole('dialog', { name: /elige qué compartir/i })).not.toBeInTheDocument();
    expect(await screen.findByText('Tu transmisión · Pantalla (Motor nativo)')).toBeInTheDocument();

    // Stopping clears the local broadcast tile immediately while stopScreenShare is still pending.
    let resolveStop!: () => void;
    bridgeMocks.stopScreenShare.mockImplementationOnce(
      () => new Promise<void>((r) => {
        resolveStop = r;
      }),
    );
    const tile = screen.getByRole('status', { name: /tu transmisión/i });
    fireEvent.click(within(tile).getByRole('button', { name: /dejar de compartir/i }));
    expect(screen.queryByText('Tu transmisión · Pantalla (Motor nativo)')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /deteniendo transmisión/i })).toBeDisabled();
    act(() => resolveStop());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /compartir pantalla/i })).not.toBeDisabled(),
    );
  });

  it.each(['setAudioSettings', 'setInputGain'] as const)(
    'VoiceStage stops before publishing when %s fails',
    async (method) => {
      resetBridgeMocks(true);
      bridgeMocks[method].mockRejectedValueOnce(new Error('RPC failed'));
      vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
        token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
      });
      const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
      render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
      expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo configurar el micrófono');
      expect(bridgeMocks.joinRoom).not.toHaveBeenCalled();
    },
  );

  it('VoiceStage shows a missing microphone until input recovers, independently of output', async () => {
    resetBridgeMocks(true);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    const notify = bridgeMocks.onEvent.mock.calls[0]![0];
    act(() => notify({ event: 'audio_device_changed', data: { kind: 'input', state: 'lost' } }));
    act(() => notify({ event: 'audio_device_changed', data: { kind: 'output', state: 'reopened' } }));
    expect(screen.getByText(/Micrófono sin conexión/)).toBeInTheDocument();
    act(() => notify({ event: 'audio_device_changed', data: { kind: 'input', state: 'reopened' } }));
    expect(screen.queryByText(/Micrófono sin conexión/)).toBeNull();
    expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(1);
  });

  it('VoiceStage stays in the call listen-only when the engine has no microphone', async () => {
    resetBridgeMocks(true);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
    });
    // The engine reports the missing input while it joins (PipeWire without sources).
    bridgeMocks.joinRoom.mockImplementation(async () => {
      const notify = bridgeMocks.onEvent.mock.calls[0]![0];
      notify({ event: 'audio_device_changed', data: { kind: 'input', state: 'unavailable' } });
      return { ok: true };
    });
    bridgeMocks.getStatus.mockResolvedValue({
      connected: true, mic_muted: false, deafened: false, mic_available: false, output_available: true,
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    expect(await screen.findByText(/No hay micrófono: estás solo escuchando/)).toBeInTheDocument();
    expect(screen.getByText('Solo escuchando: sin micrófono')).toBeInTheDocument();
    expect(screen.queryByText('Sin señal')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockRoomConnect).toHaveBeenCalledTimes(1);

    // A microphone appears: the notice goes away without rejoining.
    const notify = bridgeMocks.onEvent.mock.calls[0]![0];
    act(() => notify({ event: 'audio_device_changed', data: { kind: 'input', state: 'reopened' } }));
    expect(screen.queryByText(/No hay micrófono/)).toBeNull();
    expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(1);
  });

  it('VoiceStage warns about missing speakers without leaving the call', async () => {
    resetBridgeMocks(true);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
    });
    bridgeMocks.getStatus.mockResolvedValue({
      connected: true, mic_muted: false, deafened: false, mic_available: true, output_available: false,
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    expect(await screen.findByText(/No hay salida de audio/)).toBeInTheDocument();
    expect(screen.queryByText('Sin señal')).toBeNull();
  });

  it('VoiceStage (browser) stays connected listen-only when getUserMedia finds no microphone', async () => {
    resetBridgeMocks(false);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({ token: 'lk-main', url: '/livekit' });
    mockSetMicEnabled.mockRejectedValueOnce(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    expect(await screen.findByText(/No hay micrófono: estás solo escuchando/)).toBeInTheDocument();
    expect(screen.queryByText('Sin señal')).toBeNull();
    expect(mockRoomDisconnect).not.toHaveBeenCalled();
  });

  it('VoiceStage reports a failed live microphone change until the next successful change', async () => {
    resetBridgeMocks(true);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer',
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    const stage = (inputDeviceId: string) => (
      <VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()}
        audioSettings={{ ...DEFAULT_AUDIO_SETTINGS, inputDeviceId }} />
    );
    const { rerender } = render(stage('Mic A'));
    await waitFor(() => expect(bridgeMocks.setAudioSettings).toHaveBeenCalledTimes(2));
    bridgeMocks.setAudioSettings.mockRejectedValueOnce(new Error('RPC failed'));
    rerender(stage('Mic B'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Revisa el micrófono activo');
    rerender(stage(''));
    await waitFor(() => expect(screen.queryByText(/Revisa el micrófono activo/)).toBeNull());
  });

  it('VoiceStage hands the saved microphone to the native engine before join_room and resets it with ""', async () => {
    resetBridgeMocks(true);
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });
    // Mic A is the system default; mic B is the saved choice.
    const saved = { ...DEFAULT_AUDIO_SETTINGS, inputDeviceId: 'Mic B' };
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    const { rerender } = render(
      <VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} audioSettings={saved} />,
    );
    await waitFor(() => expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(1));

    expect(bridgeMocks.setAudioSettings).toHaveBeenCalledWith(
      expect.objectContaining({ input_device_id: 'Mic B', output_device_id: '' }),
    );
    expect(bridgeMocks.setInputGain).toHaveBeenCalled();
    const firstSettings = bridgeMocks.setAudioSettings.mock.invocationCallOrder[0]!;
    const firstGain = bridgeMocks.setInputGain.mock.invocationCallOrder[0]!;
    const join = bridgeMocks.joinRoom.mock.invocationCallOrder[0]!;
    expect(firstSettings).toBeLessThan(join);
    expect(firstGain).toBeLessThan(join);

    // Back to «Predeterminado» (mic A): the engine gets an explicit empty id, never an omitted
    // field (which it reads as "keep mic B").
    bridgeMocks.setAudioSettings.mockClear();
    rerender(
      <VoiceStage
        channel={channel}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
        audioSettings={{ ...saved, inputDeviceId: '' }}
      />,
    );
    await waitFor(() =>
      expect(bridgeMocks.setAudioSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ input_device_id: '' }),
      ),
    );
  });

  it('VoiceStage resets the share and roster when the native engine is kicked, and can join again', async () => {
    resetBridgeMocks(true);
    let bridgeHandler: ((ev: { event: string; data?: Record<string, unknown> }) => void) | null =
      null;
    bridgeMocks.onEvent.mockImplementation((cb: typeof bridgeHandler) => {
      bridgeHandler = cb;
      return () => undefined;
    });
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });
    const channel = { id: 2, name: 'Sala Principal', type: 'voice' as const };
    const { unmount } = render(
      <VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    expect(await screen.findByText('Tu transmisión · Pantalla (Motor nativo)')).toBeInTheDocument();

    // Kicked while sharing: the engine releases mic + capture and reports the disconnect.
    act(() => {
      bridgeHandler!({ event: 'connection_state_changed', data: { state: 'disconnected', room: 'sala' } });
    });
    expect(screen.queryByText('Tu transmisión · Pantalla (Motor nativo)')).not.toBeInTheDocument();
    expect(screen.getByText('Desconectado')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/se desconectó/i);

    // Entering again joins a fresh native session.
    unmount();
    render(<VoiceStage channel={channel} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />);
    await waitFor(() => expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(2));
  });

  it('VoiceStage shows the native engine reconnecting and applies status_resync as a full status', async () => {
    resetBridgeMocks(true);
    let bridgeHandler: ((ev: { event: string; data?: Record<string, unknown> }) => void) | null =
      null;
    bridgeMocks.onEvent.mockImplementation((cb: typeof bridgeHandler) => {
      bridgeHandler = cb;
      return () => undefined;
    });
    // An engine newer than this UI is still used.
    bridgeMocks.getStatus.mockResolvedValue({ connected: false, protocol: 99 });
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });
    render(
      <VoiceStage channel={{ id: 2, name: 'Sala', type: 'voice' }} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.joinRoom).toHaveBeenCalledTimes(1);

    act(() => {
      bridgeHandler!({ event: 'connection_state_changed', data: { state: 'reconnecting', room: 'sala' } });
    });
    expect(screen.getByText('Reconectando la voz...')).toBeInTheDocument();
    act(() => {
      bridgeHandler!({ event: 'connection_state_changed', data: { state: 'connected', room: 'sala' } });
    });
    expect(screen.queryByText('Reconectando la voz...')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    expect(await screen.findByText('Tu transmisión · Pantalla (Motor nativo)')).toBeInTheDocument();

    // Lost events: the resync says the share already ended.
    act(() => {
      bridgeHandler!({
        event: 'status_resync',
        data: { connected: true, screen_sharing: false, mic_muted: false, deafened: false, participants: [] },
      });
    });
    expect(screen.queryByText('Tu transmisión · Pantalla (Motor nativo)')).not.toBeInTheDocument();

    // ...or that the session itself is gone.
    act(() => {
      bridgeHandler!({ event: 'status_resync', data: { connected: false } });
    });
    expect(screen.getByText('Desconectado')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/se desconectó/i);
  });

  it('VoiceStage keeps voice in the browser and asks to update when the engine protocol is too old', async () => {
    resetBridgeMocks(true);
    // Below NATIVE_PROTOCOL_MIN (0 today, so only a negative value is "too old").
    bridgeMocks.getStatus.mockResolvedValue({ connected: false, protocol: -1 });
    roomFixture.localIdentity = 'user-1';
    roomFixture.remotes = [];
    const tokenSpy = vi
      .spyOn(api, 'getLiveKitToken')
      .mockResolvedValue({ token: 'lk-main', url: '/livekit', viewerToken: 'lk-viewer' });
    render(
      <VoiceStage channel={{ id: 2, name: 'Sala', type: 'voice' }} compact={false} onExpand={vi.fn()} onLeave={vi.fn()} />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));
    expect(bridgeMocks.joinRoom).not.toHaveBeenCalled();
    expect(tokenSpy).toHaveBeenCalledWith(2);
    expect(screen.getByText(/actualiza la app de escritorio/i)).toBeInTheDocument();
  });

  it('VoiceStage keeps the source picker open with a fresh list when the chosen window was closed', async () => {
    resetBridgeMocks(true);
    bridgeMocks.listCaptureSources
      .mockResolvedValueOnce([
        { id: 'display:1', title: 'Monitor 1', kind: 'display' },
        { id: 'window:4242', title: 'Juego X', kind: 'window' },
      ])
      .mockResolvedValue([{ id: 'display:1', title: 'Monitor 1', kind: 'display' }]);
    bridgeMocks.startScreenShare.mockRejectedValueOnce(
      new Error('Failed to start native screen capture: Capture source "window:4242" not found (it may have been closed or disconnected)'),
    );
    roomFixture.localIdentity = 'user-1-viewer';
    roomFixture.remotes = [makeRemote('user-1')];
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'lk-main',
      url: '/livekit',
      viewerToken: 'lk-viewer',
    });
    render(
      <VoiceStage
        channel={{ id: 2, name: 'Sala Principal', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    await waitFor(() => expect(mockRoomConnect).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /compartir pantalla/i }));
    fireEvent.click(screen.getByRole('button', { name: /^compartir$/i }));
    const picker = await screen.findByRole('dialog', { name: /elige qué compartir/i });
    fireEvent.click(within(picker).getByRole('radio', { name: /juego x/i }));
    fireEvent.click(within(picker).getByRole('button', { name: /^compartir$/i }));

    await waitFor(() => expect(bridgeMocks.listCaptureSources).toHaveBeenCalledTimes(2));
    const still = screen.getByRole('dialog', { name: /elige qué compartir/i });
    expect(within(still).getByRole('alert')).toHaveTextContent(/juego x.*ya no está disponible/i);
    expect(within(still).queryByRole('radio', { name: /juego x/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Tu transmisión · Pantalla (Motor nativo)')).not.toBeInTheDocument();

    // Another source can be chosen right away.
    fireEvent.click(within(still).getByRole('button', { name: /^compartir$/i }));
    await waitFor(() =>
      expect(bridgeMocks.startScreenShare).toHaveBeenLastCalledWith(
        expect.objectContaining({ source_id: 'display:1' }),
      ),
    );
  });

  it('useRoomStore handles channel:deleted for active voice channel, INVALID_URL, and 4001 WS close', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([
      { id: 1, name: 'general', type: 'text' },
      { id: 2, name: 'Sala Principal', type: 'voice' },
    ]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);

    const sockets: MockWebSocket[] = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
    }

    vi.stubGlobal('WebSocket', MockWebSocket);

    render(<StoreHarness />);

    await waitFor(() => expect(screen.getByTestId('ws-status')).toHaveTextContent('connected'));
    const socket = sockets[sockets.length - 1]!;

    fireEvent.click(screen.getByRole('button', { name: 'join-voice' }));
    expect(screen.getByTestId('voice-id')).toHaveTextContent('2');
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'voice:join', channelId: 2 }));

    fireEvent.click(screen.getByRole('button', { name: 'remove-item' }));
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'playlist:remove', itemId: 99 }));

    fireEvent.click(screen.getByRole('button', { name: 'leave-voice' }));
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'voice:leave' }));
    fireEvent.click(screen.getByRole('button', { name: 'join-voice' }));

    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({ type: 'error', code: 'INVALID_URL' }),
      });
    });
    expect(screen.getByTestId('playlist-err')).toHaveTextContent(/http/i);

    // channels:updated removing active voice channel must clear activeVoiceChannelId
    act(() => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'channels:updated',
          channels: [{ id: 1, name: 'general', type: 'text', position: 0 }],
        }),
      });
    });
    expect(screen.getByTestId('voice-id')).toHaveTextContent('none');

    // 4001 unauthorized close must log user out cleanly without scheduling reconnect
    act(() => {
      socket.onclose?.({ code: 4001 });
    });
    expect(screen.getByTestId('user')).toHaveTextContent('none');
    expect(screen.getByTestId('ws-status')).toHaveTextContent('unauthorized');
    expect(screen.getByTestId('auth-err')).toHaveTextContent(/sesión/i);
    expect(sockets).toHaveLength(1);
  });
});
