import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Track } from 'livekit-client';
import { LocalNativeBroadcastTile, VoiceStage } from '../src/components/VoiceStage.js';
import { api } from '../src/api/client.js';
import { nativeBridge } from '../src/utils/nativeBridge.js';
import { streamIdFor } from '../src/utils/streamId.js';
import { resetStickerFavorites } from '../src/utils/stickerFavorites.js';
import { playStickerSound } from '../src/utils/stickerSound.js';
import type { StickerPack, StickerReaction, User } from '../src/types/discord.js';

vi.mock('../src/utils/stickerSound.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/stickerSound.js')>();
  return {
    ...actual,
    playStickerSound: vi.fn().mockResolvedValue(true),
  };
});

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

const mockRoomState = vi.hoisted(() => ({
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

const SAMPLE_USER: User = { id: 1, username: 'alex', role: 'member' };

const SAMPLE_PACKS: StickerPack[] = [
  {
    id: 'p1',
    name: 'Gatitos',
    author: 'Ana',
    userId: 2,
    username: 'ana',
    createdAt: 1,
    stickers: [
      { id: 'aaaaaaaa-0001', animated: false, hasSound: true, soundMs: 900 },
    ],
  },
];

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

function createReactionBus() {
  const listeners = new Set<(reaction: StickerReaction) => void>();
  return {
    subscribe: (listener: (reaction: StickerReaction) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (reaction: StickerReaction) => {
      act(() => {
        for (const listener of listeners) {
          listener(reaction);
        }
      });
    },
  };
}

function installFullscreenMock() {
  let currentElement: Element | null = null;

  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    get: () => currentElement,
  });

  const requestFullscreen = vi.fn(function (this: Element) {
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

  return { requestFullscreen, exitFullscreen };
}

let seq = 0;
function makeReaction(over: Partial<StickerReaction> = {}): StickerReaction {
  return {
    reactionId: `sr-${++seq}`,
    voiceChannelId: 10,
    userId: 9,
    username: 'Beto',
    stickerId: 'aaaaaaaa-0001',
    streamId: null,
    animated: false,
    hasSound: true,
    soundMs: 900,
    sentAtMs: Date.now(),
    ...over,
  };
}

describe('streamIdFor', () => {
  it('devuelve <identidad sin sufijo -viewer>:<fuente>', () => {
    expect(streamIdFor('user-3', Track.Source.ScreenShare)).toBe('user-3:screen_share');
    expect(streamIdFor('user-3-viewer', Track.Source.ScreenShare)).toBe('user-3:screen_share');
    expect(streamIdFor('user-2', Track.Source.Camera)).toBe('user-2:camera');
  });
});

describe('LocalNativeBroadcastTile con reacciones', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(playStickerSound).mockClear();
    resetStickerFavorites();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(api, 'listStickers').mockResolvedValue(SAMPLE_PACKS);
    // The picker opens on Favoritos: keep the sample sticker there.
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['aaaaaaaa-0001'], stickers: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('mantiene abierta la barra mientras el selector está abierto, muestra cooldown y cierra con Escape', () => {
    vi.useFakeTimers();
    const bus = createReactionBus();
    const { container } = render(
      <LocalNativeBroadcastTile
        qualityLabel="1080p · 60 fps · 6.0 Mbps"
        systemAudio={true}
        previewTrack={null}
        previewUrl="data:image/png;base64,AAAA"
        onStop={vi.fn()}
        reactions={{
          streamId: 'user-1:screen_share',
          subscribe: bus.subscribe,
          soundsEnabled: true,
          user: SAMPLE_USER,
          cooldownUntil: Date.now() + 5000,
          onReact: vi.fn(),
        }}
      />,
    );

    const bar = container.querySelector('.stream-bar') as HTMLElement;
    const reactBtn = within(bar).getByRole('button', { name: 'Reaccionar con sticker' });
    expect(reactBtn).toHaveTextContent('(5 s)');

    fireEvent.click(reactBtn);
    const picker = screen.getByRole('dialog', { name: 'Stickers' });
    expect(picker).toHaveClass('is-bar');
    const anchor = container.querySelector('.stream-picker-anchor') as HTMLElement;
    const media = container.querySelector('.stream-media') as HTMLElement;
    expect(anchor).toContainElement(picker);
    expect(media).not.toContainElement(picker);

    // Con el selector abierto, hold mantiene la barra visible más allá de 4 s
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(bar).not.toHaveClass('is-hidden');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Stickers' })).toBeNull();

    // Tras cerrarlo, la barra vuelve a auto-ocultarse a los 2 s
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(bar).toHaveClass('is-hidden');
  });

  it('muestra el botón de reaccionar en la tarjeta de estado sin vista previa y envía su streamId', async () => {
    const bus = createReactionBus();
    const onReact = vi.fn();
    const { container } = render(
      <LocalNativeBroadcastTile
        qualityLabel="720p · 30 fps · 2.5 Mbps"
        systemAudio={false}
        previewTrack={null}
        previewUrl={null}
        onStop={vi.fn()}
        reactions={{
          streamId: 'user-1:screen_share',
          subscribe: bus.subscribe,
          soundsEnabled: true,
          user: SAMPLE_USER,
          cooldownUntil: 0,
          onReact,
        }}
      />,
    );

    const reactBtn = screen.getByRole('button', { name: 'Reaccionar con sticker' });
    fireEvent.click(reactBtn);

    const stickerBtn = await screen.findByRole('button', { name: 'Sticker' });
    fireEvent.click(stickerBtn);

    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith('aaaaaaaa-0001', 'user-1:screen_share');
    expect(screen.queryByRole('dialog', { name: 'Stickers' })).toBeNull();

    bus.emit(makeReaction({ streamId: 'user-1:screen_share', username: 'Ana' }));
    const frame = container.querySelector('.stream-frame') as HTMLElement;
    expect(within(frame).getByRole('img', { name: 'Sticker de Ana' })).toBeInTheDocument();
  });
});

describe('VoiceStage reacciones sobre transmisiones', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(playStickerSound).mockClear();
    resetStickerFavorites();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(nativeBridge, 'connect').mockResolvedValue(false);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({
      token: 'fake-token',
      url: 'wss://livekit.test',
    });
    vi.spyOn(api, 'listStickers').mockResolvedValue(SAMPLE_PACKS);
    // The picker opens on Favoritos: keep the sample sticker there.
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['aaaaaaaa-0001'], stickers: [] });
  });

  afterEach(() => {
    delete (Element.prototype as unknown as Record<string, unknown>).requestFullscreen;
    delete (document as unknown as Record<string, unknown>).exitFullscreen;
    delete (document as unknown as Record<string, unknown>).fullscreenElement;
  });

  it('mueve el botón Reaccionar a cada transmisión, envía su streamId y enruta las reacciones a la capa correcta', async () => {
    mockRoomState.initialRemotes = () =>
      new Map([
        ['user-2', createScreenShareRemote('user-2', 'Ana', 'screen-ana')],
        ['user-3', createScreenShareRemote('user-3', 'Luis', 'screen-luis')],
      ]);
    const bus = createReactionBus();
    const onReact = vi.fn();

    const { container } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
        stickers={{
          user: SAMPLE_USER,
          subscribe: bus.subscribe,
          onReact,
          cooldownUntil: 0,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Luis · Pantalla').length).toBeGreaterThan(0);
    });

    // Barra inferior sin botón "Reaccionar", pero mantiene el control de sonido de stickers
    const footer = container.querySelector('footer.voice-controls') as HTMLElement;
    expect(within(footer).queryByRole('button', { name: 'Reaccionar con sticker' })).toBeNull();
    expect(
      within(footer).getByRole('button', { name: 'Silenciar sonidos de stickers' }),
    ).toBeInTheDocument();

    const frames = Array.from(container.querySelectorAll<HTMLElement>('.stream-frame'));
    expect(frames).toHaveLength(2);
    const anaFrame = frames.find((f) => f.textContent?.includes('Ana · Pantalla'))!;
    const luisFrame = frames.find((f) => f.textContent?.includes('Luis · Pantalla'))!;
    const anaBar = anaFrame.querySelector('.stream-bar') as HTMLElement;
    const luisBar = luisFrame.querySelector('.stream-bar') as HTMLElement;

    const anaReactBtn = within(anaBar).getByRole('button', { name: 'Reaccionar con sticker' });
    expect(within(luisBar).getByRole('button', { name: 'Reaccionar con sticker' })).toBeInTheDocument();

    // Abrir selector en la transmisión de Ana y elegir un sticker
    fireEvent.click(anaReactBtn);
    const picker = await within(anaFrame).findByRole('dialog', { name: 'Stickers' });
    expect(anaFrame.querySelector('.stream-picker-anchor')).toContainElement(picker);
    expect(anaFrame.querySelector('.stream-media')).not.toContainElement(picker);

    fireEvent.click(await within(picker).findByRole('button', { name: 'Sticker' }));
    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith('aaaaaaaa-0001', 'user-2:screen_share');
    expect(screen.queryByRole('dialog', { name: 'Stickers' })).toBeNull();

    const stageSection = container.querySelector('section.voice-stage') as HTMLElement;
    const getGeneralLayer = () =>
      Array.from(stageSection.children).find((el) =>
        el.classList.contains('sticker-reactions'),
      ) as HTMLElement | undefined;

    // Reacción dirigida a la transmisión de Luis: solo aparece dentro de Luis y suena una vez
    vi.mocked(playStickerSound).mockClear();
    bus.emit(makeReaction({ username: 'Beto', streamId: 'user-3:screen_share' }));

    expect(within(luisFrame).getByRole('img', { name: 'Sticker de Beto' })).toBeInTheDocument();
    expect(within(anaFrame).queryByRole('img', { name: 'Sticker de Beto' })).toBeNull();
    expect(getGeneralLayer()).toBeUndefined();
    expect(playStickerSound).toHaveBeenCalledTimes(1);

    // Reacción sin streamId: aparece en la capa general de la sala y no en las transmisiones
    vi.mocked(playStickerSound).mockClear();
    bus.emit(makeReaction({ userId: 11, username: 'Cata', streamId: null }));

    const generalAfterNull = getGeneralLayer();
    expect(generalAfterNull).toBeDefined();
    expect(within(generalAfterNull!).getByRole('img', { name: 'Sticker de Cata' })).toBeInTheDocument();
    expect(within(anaFrame).queryByRole('img', { name: 'Sticker de Cata' })).toBeNull();
    expect(within(luisFrame).queryByRole('img', { name: 'Sticker de Cata' })).toBeNull();
    expect(playStickerSound).toHaveBeenCalledTimes(1);

    // Reacción con streamId de una transmisión no visible: cae a la capa general
    vi.mocked(playStickerSound).mockClear();
    bus.emit(makeReaction({ userId: 12, username: 'Dani', streamId: 'user-99:screen_share' }));

    const generalAfterUnknown = getGeneralLayer();
    expect(generalAfterUnknown).toBeDefined();
    expect(within(generalAfterUnknown!).getByRole('img', { name: 'Sticker de Dani' })).toBeInTheDocument();
    expect(within(anaFrame).queryByRole('img', { name: 'Sticker de Dani' })).toBeNull();
    expect(within(luisFrame).queryByRole('img', { name: 'Sticker de Dani' })).toBeNull();
    expect(playStickerSound).toHaveBeenCalledTimes(1);
  });

  it('permite abrir y cerrar con Escape el selector de stickers en pantalla completa', async () => {
    installFullscreenMock();
    mockRoomState.initialRemotes = () =>
      new Map([['user-2', createScreenShareRemote('user-2', 'Ana', 'screen-ana')]]);
    const bus = createReactionBus();

    const { container } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
        stickers={{
          user: SAMPLE_USER,
          subscribe: bus.subscribe,
          onReact: vi.fn(),
          cooldownUntil: 0,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('Ana · Pantalla').length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Pantalla completa' }));
    const stageArea = container.querySelector('.stage-area') as HTMLElement;
    expect(stageArea).toHaveClass('is-fullscreen');

    fireEvent.click(screen.getByRole('button', { name: 'Reaccionar con sticker' }));
    const picker = await screen.findByRole('dialog', { name: 'Stickers' });
    expect(stageArea).toContainElement(picker);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Stickers' })).toBeNull();
  });

  it('sin transmisiones visibles mantiene el botón en la barra inferior y llama onReact sin streamId', async () => {
    mockRoomState.initialRemotes = () => new Map();
    const bus = createReactionBus();
    const onReact = vi.fn();

    const { container } = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact={false}
        onExpand={vi.fn()}
        onLeave={vi.fn()}
        stickers={{
          user: SAMPLE_USER,
          subscribe: bus.subscribe,
          onReact,
          cooldownUntil: 0,
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('General')).toBeInTheDocument();
    });

    expect(container.querySelectorAll('.stream-frame')).toHaveLength(0);

    const footer = container.querySelector('footer.voice-controls') as HTMLElement;
    const reactBtn = within(footer).getByRole('button', { name: 'Reaccionar con sticker' });
    fireEvent.click(reactBtn);

    const stickerBtn = await screen.findByRole('button', { name: 'Sticker' });
    fireEvent.click(stickerBtn);

    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith('aaaaaaaa-0001');
    expect(onReact.mock.calls[0]).toEqual(['aaaaaaaa-0001']);

    bus.emit(makeReaction({ username: 'Eva', streamId: null }));
    expect(screen.getByRole('img', { name: 'Sticker de Eva' })).toBeInTheDocument();
  });
});

describe('VoiceStage barra compacta (fuera de la sala) con reacciones', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.mocked(playStickerSound).mockClear();
    resetStickerFavorites();
    mockRoomState.initialRemotes = () => new Map();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(nativeBridge, 'connect').mockResolvedValue(false);
    vi.spyOn(api, 'getLiveKitToken').mockResolvedValue({ token: 'fake-token', url: 'wss://livekit.test' });
    vi.spyOn(api, 'listStickers').mockResolvedValue(SAMPLE_PACKS);
    // The picker opens on Favoritos: keep the sample sticker there.
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['aaaaaaaa-0001'], stickers: [] });
  });

  function renderDock(extra: Partial<NonNullable<Parameters<typeof VoiceStage>[0]['stickers']>> = {}) {
    const bus = createReactionBus();
    const onReact = vi.fn();
    const view = render(
      <VoiceStage
        channel={{ id: 10, name: 'General', type: 'voice' }}
        compact
        onExpand={vi.fn()}
        onLeave={vi.fn()}
        stickers={{ user: SAMPLE_USER, subscribe: bus.subscribe, onReact, cooldownUntil: 0, ...extra }}
      />,
    );
    return { ...view, bus, onReact };
  }

  it('pone el botón junto al de silenciarse y envía una reacción general al canal (sin streamId)', async () => {
    const { container, onReact } = renderDock();
    const bar = container.querySelector('.voice-dock-actions') as HTMLElement;
    const reactBtn = within(bar).getByRole('button', { name: 'Reaccionar con sticker' });
    const micBtn = within(bar).getByTitle('Silenciar micrófono');
    expect(micBtn.nextElementSibling).toContainElement(reactBtn);
    expect(reactBtn).toHaveAttribute('title', 'Reaccionar con sticker al canal de voz');

    fireEvent.click(reactBtn);
    expect(reactBtn).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(await screen.findByRole('button', { name: 'Sticker' }));

    expect(onReact.mock.calls).toEqual([['aaaaaaaa-0001']]);
    expect(screen.queryByRole('button', { name: 'Sticker' })).toBeNull();
  });

  it('respeta el cooldown: muestra los segundos y deshabilita el selector', async () => {
    const { container, onReact } = renderDock({ cooldownUntil: Date.now() + 5_000 });
    const bar = container.querySelector('.voice-dock-actions') as HTMLElement;
    const reactBtn = within(bar).getByRole('button', { name: 'Reaccionar con sticker' });
    expect(reactBtn.getAttribute('title')).toMatch(/\(\d s\)/);
    fireEvent.click(reactBtn);
    expect(await screen.findByText(/Espera \d s para volver a reaccionar/)).toBeInTheDocument();
    const sticker = await screen.findByRole('button', { name: 'Sticker' });
    fireEvent.click(sticker);
    expect(onReact).not.toHaveBeenCalled();
  });

  it('en la pestaña de lista envía al video y no duplica las reacciones que muestra el reproductor', async () => {
    const { container, onReact, bus } = renderDock({
      dockTargetStreamId: 'playlist',
      shownElsewhere: ['playlist'],
    });
    const bar = container.querySelector('.voice-dock-actions') as HTMLElement;
    const reactBtn = within(bar).getByRole('button', { name: 'Reaccionar con sticker' });
    expect(reactBtn).toHaveAttribute('title', 'Reaccionar con sticker al video');
    fireEvent.click(reactBtn);
    fireEvent.click(await screen.findByRole('button', { name: 'Sticker' }));
    expect(onReact.mock.calls).toEqual([['aaaaaaaa-0001', 'playlist']]);

    bus.emit(makeReaction({ username: 'Lista', streamId: 'playlist' }));
    expect(screen.queryByRole('img', { name: 'Sticker de Lista' })).toBeNull();
    expect(playStickerSound).not.toHaveBeenCalled();

    // Las reacciones de la llamada solo se ven en la pestaña de voz, no en la barra compacta.
    bus.emit(makeReaction({ userId: 20, username: 'Canal', streamId: null }));
    expect(screen.queryByRole('img', { name: 'Sticker de Canal' })).toBeNull();
  });

  it('la barra compacta no dibuja ninguna reacción (cada pestaña muestra las suyas)', () => {
    const { bus } = renderDock();
    bus.emit(makeReaction({ username: 'Lista', streamId: 'playlist' }));
    bus.emit(makeReaction({ userId: 21, username: 'Canal', streamId: null }));
    expect(screen.queryByRole('img', { name: /Sticker de/ })).toBeNull();
    expect(playStickerSound).not.toHaveBeenCalled();
  });

  it('avisa del ensordecido para silenciar los stickers del reproductor', async () => {
    const onDeafenedChange = vi.fn();
    const { container } = renderDock({ onDeafenedChange });
    expect(onDeafenedChange).toHaveBeenLastCalledWith(false);
    const bar = container.querySelector('.voice-dock-actions') as HTMLElement;
    fireEvent.click(within(bar).getByTitle('Ensordecer'));
    await waitFor(() => expect(onDeafenedChange).toHaveBeenLastCalledWith(true));
  });
});
