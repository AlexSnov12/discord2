import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { sliderToGain } from '../src/utils/volumeCurve.js';
import { DEFAULT_STREAM_VOLUME } from '../src/utils/listeningPrefs.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomEvent, Track } from 'livekit-client';
import {
  isEditableKeyboardTarget,
  isFullscreenSideStrip,
  isParticipantsToggleShortcut,
  isStreamAutoMuted,
  shouldShowParticipantsPanelByDefault,
} from '../src/utils/fullscreenStage.js';
import { LocalNativeBroadcastTile, TrackVideoTile, VoiceStage } from '../src/components/VoiceStage.js';
import { api } from '../src/api/client.js';
import { nativeBridge } from '../src/utils/nativeBridge.js';

interface MockPublication {
  trackSid: string;
  kind: Track.Kind;
  source: Track.Source;
  isMuted: boolean;
  isSubscribed: boolean;
  setSubscribed: ReturnType<typeof vi.fn>;
  setVideoQuality: ReturnType<typeof vi.fn>;
  track: {
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  };
}

interface MockParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  isMicrophoneEnabled: boolean;
  isCameraEnabled: boolean;
  isScreenShareEnabled: boolean;
  trackPublications: Map<string, MockPublication>;
  setMicrophoneEnabled?: ReturnType<typeof vi.fn>;
  getTrackPublication?: ReturnType<typeof vi.fn>;
}

interface MockRoomHandle {
  emit: (event: string, ...args: unknown[]) => void;
  remoteParticipants: Map<string, MockParticipant>;
}

const mockRoomState = vi.hoisted(() => ({
  latest: null as MockRoomHandle | null,
  initialRemotes: () => new Map<string, MockParticipant>(),
}));

vi.mock('livekit-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('livekit-client')>();

  class MockRoom {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    localParticipant: MockParticipant;
    remoteParticipants: Map<string, MockParticipant>;

    constructor() {
      this.localParticipant = {
        identity: 'user-1',
        name: 'Alex',
        isLocal: true,
        isMicrophoneEnabled: true,
        isCameraEnabled: false,
        isScreenShareEnabled: false,
        trackPublications: new Map(),
        setMicrophoneEnabled: vi.fn().mockResolvedValue(undefined),
        getTrackPublication: vi.fn(() => undefined),
      };
      this.remoteParticipants = mockRoomState.initialRemotes();
      mockRoomState.latest = {
        emit: (event, ...args) => this.emit(event, ...args),
        remoteParticipants: this.remoteParticipants,
      };
    }

    on(event: string, listener: (...args: unknown[]) => void) {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(listener);
      return this;
    }

    emit(event: string, ...args: unknown[]) {
      const set = this.listeners.get(event);
      if (!set) return;
      for (const listener of set) {
        listener(...args);
      }
    }

    async connect() {
      this.emit(actual.RoomEvent.ConnectionStateChanged, actual.ConnectionState.Connected);
    }

    async disconnect() {
      return undefined;
    }

    async switchActiveDevice() {
      return undefined;
    }
  }

  return {
    ...actual,
    Room: MockRoom,
  };
});

function createScreenShareRemote(identity: string, name: string, trackSid: string): MockParticipant {
  const pub: MockPublication = {
    trackSid,
    kind: Track.Kind.Video,
    source: Track.Source.ScreenShare,
    isMuted: false,
    isSubscribed: true,
    setSubscribed: vi.fn(),
    setVideoQuality: vi.fn(),
    track: {
      attach: vi.fn(),
      detach: vi.fn(),
    },
  };
  return {
    identity,
    name,
    isLocal: false,
    isMicrophoneEnabled: true,
    isCameraEnabled: false,
    isScreenShareEnabled: true,
    trackPublications: new Map([[trackSid, pub]]),
  };
}

function installFullscreenMock() {
  let currentElement: Element | null = null;
  let lastRequestedElement: Element | null = null;

  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    get: () => currentElement,
  });

  const requestFullscreen = vi.fn(function (this: Element) {
    lastRequestedElement = this;
    currentElement = this;
    document.dispatchEvent(new Event('fullscreenchange'));
    return Promise.resolve();
  });

  const exitFullscreen = vi.fn(() => {
    currentElement = null;
    document.dispatchEvent(new Event('fullscreenchange'));
    return Promise.resolve();
  });

  Object.defineProperty(Element.prototype, 'requestFullscreen', {
    configurable: true,
    writable: true,
    value: requestFullscreen,
  });

  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true,
    writable: true,
    value: exitFullscreen,
  });

  return {
    requestFullscreen,
    exitFullscreen,
    getRequestedElement: () => lastRequestedElement,
    setFullscreenElement(el: Element | null) {
      currentElement = el;
      document.dispatchEvent(new Event('fullscreenchange'));
    },
  };
}

function setViewportSize(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  });
}

describe('fullscreenStage helpers', () => {
  it('shouldShowParticipantsPanelByDefault evalúa el umbral 900x600', () => {
    expect(shouldShowParticipantsPanelByDefault(900, 600)).toBe(true);
    expect(shouldShowParticipantsPanelByDefault(1920, 1080)).toBe(true);
    expect(shouldShowParticipantsPanelByDefault(899, 600)).toBe(false);
    expect(shouldShowParticipantsPanelByDefault(900, 599)).toBe(false);
    expect(shouldShowParticipantsPanelByDefault(640, 480)).toBe(false);
    expect(shouldShowParticipantsPanelByDefault(Number.NaN, 700)).toBe(false);
    expect(shouldShowParticipantsPanelByDefault(1200, Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('isFullscreenSideStrip usa el umbral de 900 px de ancho', () => {
    expect(isFullscreenSideStrip(900)).toBe(true);
    expect(isFullscreenSideStrip(1280)).toBe(true);
    expect(isFullscreenSideStrip(899)).toBe(false);
    expect(isFullscreenSideStrip(0)).toBe(false);
  });

  it('isParticipantsToggleShortcut acepta P sin modificadores e ignora campos editables', () => {
    const div = document.createElement('div');
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');

    expect(isEditableKeyboardTarget(input)).toBe(true);
    expect(isEditableKeyboardTarget(textarea)).toBe(true);
    expect(isEditableKeyboardTarget(select)).toBe(true);
    expect(isEditableKeyboardTarget(editable)).toBe(true);
    expect(isEditableKeyboardTarget(div)).toBe(false);

    const base = { ctrlKey: false, metaKey: false, altKey: false, target: div };
    expect(isParticipantsToggleShortcut({ ...base, key: 'p' })).toBe(true);
    expect(isParticipantsToggleShortcut({ ...base, key: 'P' })).toBe(true);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', repeat: true })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', ctrlKey: true })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', metaKey: true })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', altKey: true })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'x' })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', target: input })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', target: textarea })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', target: select })).toBe(false);
    expect(isParticipantsToggleShortcut({ ...base, key: 'p', target: editable })).toBe(false);
  });
});

describe('Botones de pantalla completa en tiles de transmisión', () => {
  it('TrackVideoTile alterna etiquetas y muestra el botón de participantes solo en pantalla completa', () => {
    const mockTrack = { attach: vi.fn(), detach: vi.fn() } as unknown as Track;
    const onToggleFullscreen = vi.fn();
    const onToggleParticipantsPanel = vi.fn();
    const entry = {
      key: 'user-2-screen',
      participantIdentity: 'user-2',
      participantName: 'Ana',
      isLocal: false,
      source: Track.Source.ScreenShare,
      track: mockTrack,
    };

    const { rerender } = render(
      <TrackVideoTile
        entry={entry}
        isSpeaking={false}
        isPinned={false}
        isMuted={false}
        volume={1}
        isFullscreen={false}
        participantsPanelOpen={true}
        onTogglePin={vi.fn()}
        onToggleMute={vi.fn()}
        onVolumeChange={vi.fn()}
        onToggleFullscreen={onToggleFullscreen}
        onToggleParticipantsPanel={onToggleParticipantsPanel}
        onHide={vi.fn()}
      />,
    );

    const enterBtn = screen.getByRole('button', { name: 'Pantalla completa' });
    fireEvent.click(enterBtn);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /participantes/i })).not.toBeInTheDocument();

    rerender(
      <TrackVideoTile
        entry={entry}
        isSpeaking={false}
        isPinned={false}
        isMuted={false}
        volume={1}
        isFullscreen={true}
        participantsPanelOpen={true}
        onTogglePin={vi.fn()}
        onToggleMute={vi.fn()}
        onVolumeChange={vi.fn()}
        onToggleFullscreen={onToggleFullscreen}
        onToggleParticipantsPanel={onToggleParticipantsPanel}
        onHide={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Salir de pantalla completa' })).toBeInTheDocument();
    const toggleStripBtn = screen.getByRole('button', { name: 'Ocultar participantes' });
    fireEvent.click(toggleStripBtn);
    expect(onToggleParticipantsPanel).toHaveBeenCalledTimes(1);
  });

  it('LocalNativeBroadcastTile expone pantalla completa tanto con vista previa como en tarjeta de estado', () => {
    const onToggleFullscreen = vi.fn();
    const onToggleParticipantsPanel = vi.fn();

    const { rerender } = render(
      <LocalNativeBroadcastTile
        qualityLabel="1080p · 60 fps · 6.0 Mbps"
        systemAudio={true}
        previewTrack={null}
        previewUrl={null}
        isFullscreen={false}
        participantsPanelOpen={false}
        onToggleFullscreen={onToggleFullscreen}
        onToggleParticipantsPanel={onToggleParticipantsPanel}
        onStop={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Pantalla completa' }));
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /participantes/i })).not.toBeInTheDocument();

    rerender(
      <LocalNativeBroadcastTile
        qualityLabel="1080p · 60 fps · 6.0 Mbps"
        systemAudio={true}
        previewTrack={null}
        previewUrl="data:image/png;base64,AAAA"
        isFullscreen={true}
        participantsPanelOpen={false}
        onToggleFullscreen={onToggleFullscreen}
        onToggleParticipantsPanel={onToggleParticipantsPanel}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Salir de pantalla completa' })).toBeInTheDocument();
    const showParticipantsBtn = screen.getByRole('button', { name: 'Mostrar participantes' });
    fireEvent.click(showParticipantsBtn);
    expect(onToggleParticipantsPanel).toHaveBeenCalledTimes(1);
  });
});

describe('VoiceStage pantalla completa del escenario', () => {
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;

  beforeEach(() => {
    vi.restoreAllMocks();
    setViewportSize(1280, 720);
    vi.spyOn(nativeBridge, 'connect').mockResolvedValue(false);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'fake-token',
      url: 'wss://livekit.test',
    });
    mockRoomState.initialRemotes = () =>
      new Map([
        ['user-2', createScreenShareRemote('user-2', 'Ana', 'screen-ana')],
        ['user-3', createScreenShareRemote('user-3', 'Luis', 'screen-luis')],
      ]);
  });

  afterEach(() => {
    setViewportSize(originalWidth, originalHeight);
    delete (Element.prototype as unknown as Record<string, unknown>).requestFullscreen;
    delete (document as unknown as Record<string, unknown>).exitFullscreen;
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
    vi.unstubAllGlobals();
  });

  it('entra y sale de pantalla completa sobre .stage-area, alterna la tira con P e ignora P en inputs', async () => {
    const fs = installFullscreenMock();

    const { container } = render(
      <div>
        <VoiceStage
          channel={{ id: 10, name: 'General', type: 'voice' }}
          compact={false}
          onExpand={vi.fn()}
          onLeave={vi.fn()}
        />
        <input aria-label="Chat de prueba" />
      </div>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Luis · Pantalla').length).toBeGreaterThan(0);
    });

    const stageArea = container.querySelector('.stage-area') as HTMLElement;
    expect(stageArea).not.toHaveClass('is-fullscreen');

    const fullscreenButtons = screen.getAllByRole('button', { name: 'Pantalla completa' });
    fireEvent.click(fullscreenButtons[0]!);

    expect(fs.requestFullscreen).toHaveBeenCalledTimes(1);
    expect(fs.getRequestedElement()).toBe(stageArea);
    expect(stageArea).toHaveClass('is-fullscreen');
    expect(screen.getByRole('button', { name: 'Salir de pantalla completa' })).toBeInTheDocument();

    // La otra transmisión se oculta con clase CSS pero permanece montada para no cortar su suscripción
    const frames = container.querySelectorAll('.stream-frame');
    expect(frames).toHaveLength(2);
    expect(frames[0]).not.toHaveClass('is-hidden-by-fullscreen');
    expect(frames[1]).toHaveClass('is-hidden-by-fullscreen');

    // En ventana ancha (>= 900x600), la tira aparece abierta a la derecha (is-side)
    const strip = container.querySelector('.stage-participants') as HTMLElement;
    expect(strip).toBeInTheDocument();
    expect(strip).toHaveClass('is-side');

    // Atajo P oculta y vuelve a mostrar la tira de participantes
    fireEvent.keyDown(window, { key: 'p' });
    expect(container.querySelector('.stage-participants')).toBeNull();
    expect(screen.getByRole('button', { name: 'Mostrar participantes' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'P' });
    expect(container.querySelector('.stage-participants')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ocultar participantes' })).toBeInTheDocument();

    // P escrito en un input no debe alternar la tira
    const input = screen.getByLabelText('Chat de prueba');
    input.focus();
    fireEvent.keyDown(input, { key: 'p' });
    expect(container.querySelector('.stage-participants')).toBeInTheDocument();
    input.blur();

    // Ctrl+P tampoco debe alternar la tira
    fireEvent.keyDown(window, { key: 'p', ctrlKey: true });
    expect(container.querySelector('.stage-participants')).toBeInTheDocument();

    // Al salir desde el navegador/Escape (fullscreenchange con fullscreenElement = null)
    act(() => {
      fs.setFullscreenElement(null);
    });
    expect(stageArea).not.toHaveClass('is-fullscreen');
    expect(screen.queryByRole('button', { name: 'Salir de pantalla completa' })).not.toBeInTheDocument();
    expect(frames[1]).not.toHaveClass('is-hidden-by-fullscreen');

    // Al volver a entrar y pulsar el botón "Salir de pantalla completa", llama a document.exitFullscreen
    fireEvent.click(screen.getAllByRole('button', { name: 'Pantalla completa' })[0]!);
    expect(stageArea).toHaveClass('is-fullscreen');
    fireEvent.click(screen.getByRole('button', { name: 'Salir de pantalla completa' }));
    expect(fs.exitFullscreen).toHaveBeenCalledTimes(1);
    expect(stageArea).not.toHaveClass('is-fullscreen');
  });

  it('en ventanas pequeñas oculta la tira por defecto y usa is-bottom al abrirla', async () => {
    setViewportSize(800, 500);
    installFullscreenMock();

    const { container } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Pantalla completa' })[0]!);

    const stageArea = container.querySelector('.stage-area') as HTMLElement;
    expect(stageArea).toHaveClass('is-fullscreen');
    expect(container.querySelector('.stage-participants')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Mostrar participantes' }));
    const strip = container.querySelector('.stage-participants') as HTMLElement;
    expect(strip).toBeInTheDocument();
    expect(strip).toHaveClass('is-bottom');
  });

  it('sale automáticamente de pantalla completa si la transmisión desaparece y no falla si no hay Fullscreen API', async () => {
    // 1. Sin Fullscreen API soportada: no lanza errores y no entra en pantalla completa
    const { container, unmount } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
    });

    const stageAreaNoFs = container.querySelector('.stage-area') as HTMLElement;
    fireEvent.click(screen.getAllByRole('button', { name: 'Pantalla completa' })[0]!);
    expect(stageAreaNoFs).not.toHaveClass('is-fullscreen');
    unmount();

    // 2. Con Fullscreen API: si la transmisión desaparece, sale de pantalla completa
    const fs = installFullscreenMock();
    const { container: c2 } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getAllByRole('button', { name: 'Pantalla completa' })[0]!);
    const stageArea = c2.querySelector('.stage-area') as HTMLElement;
    expect(stageArea).toHaveClass('is-fullscreen');

    act(() => {
      const ana = mockRoomState.latest?.remoteParticipants.get('user-2');
      ana?.trackPublications.clear();
      mockRoomState.latest?.emit(RoomEvent.TrackUnpublished);
    });

    await waitFor(() => {
      expect(fs.exitFullscreen).toHaveBeenCalledTimes(1);
      expect(stageArea).not.toHaveClass('is-fullscreen');
    });
  });
});

describe('isStreamAutoMuted', () => {
  it('solo silencia el audio de pantalla de otras identidades mientras hay pantalla completa', () => {
    expect(isStreamAutoMuted(Track.Source.ScreenShareAudio, 'user-3', 'user-2')).toBe(true);
    expect(isStreamAutoMuted(Track.Source.ScreenShareAudio, 'user-2', 'user-2')).toBe(false);
    expect(isStreamAutoMuted(Track.Source.Microphone, 'user-3', 'user-2')).toBe(false);
    expect(isStreamAutoMuted(Track.Source.ScreenShareAudio, 'user-3', null)).toBe(false);
  });
});

describe('Silencio automático de otras transmisiones en pantalla completa', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setViewportSize(1280, 720);
    vi.spyOn(nativeBridge, 'connect').mockResolvedValue(false);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({ token: 'fake-token', url: 'wss://livekit.test' });
    const withAudio = (identity: string, name: string) => {
      const p = createScreenShareRemote(identity, name, `screen-${identity}`);
      const audioPub = (sid: string, source: Track.Source): MockPublication => ({
        trackSid: sid,
        kind: Track.Kind.Audio,
        source,
        isMuted: false,
        isSubscribed: true,
        setSubscribed: vi.fn(),
        setVideoQuality: vi.fn(),
        track: { attach: vi.fn(), detach: vi.fn() },
      });
      p.trackPublications.set(`sa-${identity}`, audioPub(`sa-${identity}`, Track.Source.ScreenShareAudio));
      p.trackPublications.set(`mic-${identity}`, audioPub(`mic-${identity}`, Track.Source.Microphone));
      return p;
    };
    mockRoomState.initialRemotes = () =>
      new Map([
        ['user-2', withAudio('user-2', 'Ana')],
        ['user-3', withAudio('user-3', 'Luis')],
      ]);
  });

  afterEach(() => {
    delete (Element.prototype as unknown as Record<string, unknown>).requestFullscreen;
    delete (document as unknown as Record<string, unknown>).exitFullscreen;
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
  });

  it('silencia solo las otras transmisiones, no toca voces ni volumen, y restaura al salir', async () => {
    const fs = installFullscreenMock();
    const { container } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
      />,
    );
    await waitFor(() => expect(container.querySelectorAll('.sr-only audio')).toHaveLength(4));
    // Order: Ana screen audio, Ana mic, Luis screen audio, Luis mic.
    const audios = () => Array.from(container.querySelectorAll<HTMLAudioElement>('.sr-only audio'));
    expect(audios().map((a) => a.muted)).toEqual([false, false, false, false]);

    // Ana's stream is the first fullscreen button.
    fireEvent.click(screen.getAllByRole('button', { name: 'Pantalla completa' })[0]!);
    await waitFor(() => expect(audios().map((a) => a.muted)).toEqual([false, false, true, false]));
    // Stream audio plays at its own default (−6 dB), voices at 100 %; muting changes neither.
    const streamGain = sliderToGain(DEFAULT_STREAM_VOLUME);
    expect(audios().map((a) => a.volume)).toEqual([streamGain, 1, streamGain, 1]);

    act(() => fs.setFullscreenElement(null));
    await waitFor(() => expect(audios().map((a) => a.muted)).toEqual([false, false, false, false]));
  });
});
