import { useState } from 'react';
import { sliderToGain, youtubeVolumeFromGain } from '../src/utils/volumeCurve.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { PlaylistState } from '../src/types/discord.js';

const YT_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

function makePlaylist(url: string, title: string, extra: Partial<PlaylistState> = {}): PlaylistState {
  return {
    queue: [{ id: 1, url, title }],
    currentIndex: 0,
    isPlaying: false,
    positionSec: 0,
    updatedAtMs: Date.now(),
    ...extra,
  };
}

const mp3Playlist = makePlaylist('https://cdn.example.com/song.mp3', 'Canción MP3');
const mp4Playlist = makePlaylist('https://cdn.example.com/clip.mp4', 'Clip MP4');
const ytPlaylist = makePlaylist(YT_URL, 'Video YT');

type View = 'playlist' | 'chat';

/** Réplica mínima del cableado de App.tsx: misma condición de montaje y misma posición en el árbol. */
function Harness({
  playlist,
  onEnded,
  dockHost,
}: {
  playlist: PlaylistState;
  onEnded?: (id: string | number) => void;
  dockHost?: HTMLElement | null;
}) {
  const [view, setView] = useState<View>('playlist');
  const [joined, setJoined] = useState(false);
  return (
    <div className="stage-body">
      <button type="button" onClick={() => setView('chat')}>
        Ir al chat
      </button>
      <button type="button" onClick={() => setView('playlist')}>
        Ir a la vista playlist
      </button>
      {view === 'chat' && <div data-testid="chat">chat</div>}
      {(view === 'playlist' || joined) && (
        <PlaylistPanel
          playlist={playlist}
          error={null}
          onAdd={vi.fn()}
          onControl={vi.fn()}
          onRemove={vi.fn()}
          onMove={vi.fn()}
          onEnded={onEnded}
          joined={joined}
          onJoin={() => setJoined(true)}
          onLeave={() => setJoined(false)}
          background={view !== 'playlist'}
          onOpen={() => setView('playlist')}
          dockHost={dockHost}
        />
      )}
    </div>
  );
}

// --- Fake YouTube IFrame API -------------------------------------------------------------------

const ytPlayers: FakePlayer[] = [];

class FakePlayer {
  iframe = document.createElement('iframe');
  opts: { events?: { onReady?: () => void; onStateChange?: (e: { data: number }) => void } };
  destroy = vi.fn(() => {
    this.iframe.remove();
  });
  seekTo = vi.fn();
  playVideo = vi.fn();
  pauseVideo = vi.fn();
  setVolume = vi.fn();
  mute = vi.fn();
  unMute = vi.fn();
  getCurrentTime = vi.fn(() => 0);
  getDuration = vi.fn(() => 200);
  loadVideoById = vi.fn();
  cueVideoById = vi.fn();

  constructor(el: HTMLElement | string, opts: FakePlayer['opts']) {
    this.opts = opts;
    // La API real sustituye el nodo de montaje por un <iframe>.
    (el as HTMLElement).replaceWith(this.iframe);
    ytPlayers.push(this);
  }
}

function installFakeYT() {
  window.YT = { Player: FakePlayer as unknown as NonNullable<Window['YT']>['Player'] };
}

const joinButton = () => screen.getByRole('button', { name: /unirse a la reproducción/i });
const leaveButton = () => screen.getByRole('button', { name: /desconectar de la playlist/i });

describe('Reproducción compartida de fondo', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    ytPlayers.length = 0;
    delete window.YT;
  });

  afterEach(() => {
    delete window.YT;
    vi.unstubAllGlobals();
  });

  describe('sin unirse', () => {
    it.each([
      ['audio directo', mp3Playlist, 'Canción MP3'],
      ['video directo', mp4Playlist, 'Clip MP4'],
      ['iframe YouTube', ytPlaylist, 'Video YT'],
    ])('no crea ningún medio (%s) y ofrece "Unirse a la reproducción"', (_name, playlist, title) => {
      installFakeYT();
      const { container } = render(<Harness playlist={playlist} />);

      expect(container.querySelector('audio')).toBeNull();
      expect(container.querySelector('video')).toBeNull();
      expect(container.querySelector('iframe')).toBeNull();
      expect(ytPlayers).toHaveLength(0);

      const frame = container.querySelector('.player-frame') as HTMLElement;
      expect(within(frame).getByRole('button', { name: /unirse a la reproducción/i })).toBeInTheDocument();

      // Cola y controles compartidos siguen disponibles
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /reproducir/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /siguiente/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: new RegExp(`quitar ${title}`, 'i') })).toBeInTheDocument();
      expect(screen.getByPlaceholderText(/busca una canción/i)).toBeInTheDocument();

      // Sin unirse no hacen falta resincronizar, volumen local ni desconectar
      expect(screen.queryByRole('button', { name: /resincronizar/i })).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/volumen del reproductor/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /desconectar de la playlist/i })).not.toBeInTheDocument();
    });

    it('no reproduce aunque la pista esté en marcha', () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play');
      render(<Harness playlist={{ ...mp3Playlist, isPlaying: true }} />);
      expect(playSpy).not.toHaveBeenCalled();
    });
  });

  describe('unido', () => {
    it('unirse crea el reproductor y aparece "Desconectar de la playlist"', () => {
      const { container } = render(<Harness playlist={mp3Playlist} />);
      fireEvent.click(joinButton());

      expect(container.querySelector('audio')).not.toBeNull();
      expect(leaveButton()).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /resincronizar/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /unirse a la reproducción/i })).not.toBeInTheDocument();
    });

    it('desde la vista playlist, desconectar elimina el medio y se puede volver a unir respetando mute', () => {
      const { container } = render(<Harness playlist={mp3Playlist} />);
      fireEvent.click(joinButton());
      const first = container.querySelector('audio') as HTMLAudioElement;
      expect(first.volume).toBeCloseTo(sliderToGain(0.85));

      fireEvent.click(screen.getByRole('button', { name: /silenciar reproductor/i }));
      expect(first.muted).toBe(true);

      fireEvent.click(leaveButton());
      expect(container.querySelector('audio')).toBeNull();
      expect(first.isConnected).toBe(false);
      expect(joinButton()).toBeInTheDocument();

      fireEvent.click(joinButton());
      const second = container.querySelector('audio') as HTMLAudioElement;
      expect(second).not.toBe(first);
      expect(second.muted).toBe(true);
      expect(second.volume).toBeCloseTo(sliderToGain(0.85));
    });
  });

  describe('en segundo plano', () => {
    const modes = [
      { name: 'audio directo', playlist: mp3Playlist, relay: false, selector: 'audio' },
      { name: 'video directo', playlist: mp4Playlist, relay: false, selector: 'video' },
      { name: 'relay solo audio (audio-proxy)', playlist: ytPlaylist, relay: true, selector: 'audio' },
    ];

    function joinAndGetMedia(container: HTMLElement, relay: boolean, selector: string) {
      if (relay) {
        fireEvent.click(screen.getByLabelText(/modo solo audio/i));
      }
      fireEvent.click(joinButton());
      const el = container.querySelector<HTMLMediaElement>(selector);
      expect(el).not.toBeNull();
      return el as HTMLMediaElement;
    }

    it.each(modes)('conserva EL MISMO nodo al cambiar de vista ($name)', ({ playlist, relay, selector }) => {
      const { container } = render(<Harness playlist={playlist} />);
      const el = joinAndGetMedia(container, relay, selector);
      if (relay) {
        expect(el.getAttribute('src')).toContain('/api/media/audio-proxy?url=');
      }

      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

      expect(screen.getByTestId('chat')).toBeInTheDocument();
      expect(container.querySelector(selector)).toBe(el);
      expect(el.isConnected).toBe(true);

      // La sección sigue montada, fuera de pantalla y aislada (nunca display:none)
      const section = el.closest('.panel-stage') as HTMLElement;
      expect(section).toHaveClass('is-background');
      expect(section).toHaveAttribute('aria-hidden', 'true');
      expect(section).toHaveAttribute('inert');
      expect(section.style.display).not.toBe('none');

      // La barra de fondo es hermana de la sección, no hija
      const bar = screen.getByRole('region', { name: /segundo plano/i });
      expect(section.contains(bar)).toBe(false);
      expect(bar.parentElement).toBe(section.parentElement);

      fireEvent.click(within(bar).getByRole('button', { name: /abrir playlist/i }));

      expect(container.querySelector(selector)).toBe(el);
      expect(section).not.toHaveClass('is-background');
      expect(section).not.toHaveAttribute('inert');
      expect(section).not.toHaveAttribute('aria-hidden');
      expect(screen.queryByRole('region', { name: /segundo plano/i })).not.toBeInTheDocument();
    });

    it.each(modes)('onEnded sigue avanzando en segundo plano ($name)', ({ playlist, relay, selector }) => {
      const onEnded = vi.fn();
      const { container } = render(<Harness playlist={playlist} onEnded={onEnded} />);
      const el = joinAndGetMedia(container, relay, selector);

      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
      fireEvent.ended(el);

      expect(onEnded).toHaveBeenCalledTimes(1);
      expect(onEnded).toHaveBeenCalledWith(1);
    });

    it('la corrección de drift sigue activa en segundo plano', () => {
      const { container, rerender } = render(<Harness playlist={mp3Playlist} />);
      const el = joinAndGetMedia(container, false, 'audio');
      let currentTime = 0;
      Object.defineProperty(el, 'currentTime', {
        configurable: true,
        get: () => currentTime,
        set: (value: number) => {
          currentTime = value;
        },
      });

      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
      rerender(<Harness playlist={{ ...mp3Playlist, positionSec: 100, updatedAtMs: Date.now() }} />);

      expect(container.querySelector('audio')).toBe(el);
      expect(currentTime).toBe(100);
    });

    it('la barra muestra la pista, silencia y ajusta volumen sobre el mismo elemento', () => {
      const { container } = render(<Harness playlist={mp3Playlist} />);
      const el = joinAndGetMedia(container, false, 'audio');
      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

      const bar = screen.getByRole('region', { name: /segundo plano/i });
      expect(within(bar).getByText('Canción MP3')).toBeInTheDocument();

      fireEvent.click(within(bar).getByRole('button', { name: /silenciar playlist/i }));
      expect(el.muted).toBe(true);
      fireEvent.click(within(bar).getByRole('button', { name: /activar sonido de la playlist/i }));
      expect(el.muted).toBe(false);

      fireEvent.change(within(bar).getByLabelText(/volumen de la playlist/i), {
        target: { value: '0.4' },
      });
      expect(el.volume).toBeCloseTo(sliderToGain(0.4));
    });

    it('en el móvil la barra va al hueco del cajón (dockHost) y no al pie de la vista', () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 720px)',
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }));
      const dock = document.createElement('div');
      dock.className = 'sidebar-playlist-dock';
      document.body.appendChild(dock);
      try {
        const { container } = render(<Harness playlist={mp3Playlist} dockHost={dock} />);
        joinAndGetMedia(container, false, 'audio');
        fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

        const bar = screen.getByRole('region', { name: /segundo plano/i });
        expect(dock.contains(bar)).toBe(true);
        expect(container.querySelector('.stage-body > .playlist-mini-bar')).toBeNull();
        // Los controles siguen funcionando desde el cajón.
        fireEvent.click(within(bar).getByRole('button', { name: /desconectar de la playlist/i }));
        expect(dock.querySelector('.playlist-mini-bar')).toBeNull();
      } finally {
        dock.remove();
      }
    });

    it('en pantalla ancha ignora dockHost y deja la barra al pie de la vista', () => {
      const dock = document.createElement('div');
      document.body.appendChild(dock);
      try {
        const { container } = render(<Harness playlist={mp3Playlist} dockHost={dock} />);
        joinAndGetMedia(container, false, 'audio');
        fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
        expect(container.querySelector('.stage-body > .playlist-mini-bar')).not.toBeNull();
        expect(dock.childElementCount).toBe(0);
      } finally {
        dock.remove();
      }
    });

    it('desconectar desde la barra elimina el panel y el medio', () => {
      const { container } = render(<Harness playlist={mp3Playlist} />);
      const el = joinAndGetMedia(container, false, 'audio');
      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

      const bar = screen.getByRole('region', { name: /segundo plano/i });
      fireEvent.click(within(bar).getByRole('button', { name: /desconectar de la playlist/i }));

      expect(container.querySelector('audio')).toBeNull();
      expect(container.querySelector('.panel-stage')).toBeNull();
      expect(el.isConnected).toBe(false);
      expect(screen.queryByRole('region', { name: /segundo plano/i })).not.toBeInTheDocument();
    });

    it('la barra avisa si el autoplay está bloqueado y permite reactivar', async () => {
      const playSpy = vi
        .spyOn(HTMLMediaElement.prototype, 'play')
        .mockRejectedValue(new Error('NotAllowedError'));
      const { container } = render(<Harness playlist={{ ...mp3Playlist, isPlaying: true }} />);
      joinAndGetMedia(container, false, 'audio');
      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

      const bar = screen.getByRole('region', { name: /segundo plano/i });
      const reactivate = await within(bar).findByRole('button', { name: /reactivar audio/i });

      playSpy.mockResolvedValue(undefined);
      playSpy.mockClear();
      fireEvent.click(reactivate);

      expect(playSpy).toHaveBeenCalled();
      await waitFor(() =>
        expect(within(bar).queryByRole('button', { name: /reactivar audio/i })).not.toBeInTheDocument(),
      );
    });

    it('la barra muestra el fallo del relay y permite reintentar', () => {
      const { container } = render(<Harness playlist={ytPlaylist} />);
      const el = joinAndGetMedia(container, true, 'audio');
      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));

      fireEvent.error(el);
      const bar = screen.getByRole('region', { name: /segundo plano/i });
      expect(within(bar).getByText(/falló el relay/i)).toBeInTheDocument();

      fireEvent.click(within(bar).getByRole('button', { name: /reintentar/i }));
      expect(within(bar).queryByText(/falló el relay/i)).not.toBeInTheDocument();
    });
  });

  describe('iframe de YouTube', () => {
    it('no se recrea al cambiar de vista y se destruye al desconectar', async () => {
      installFakeYT();
      const { container, rerender } = render(<Harness playlist={ytPlaylist} />);
      expect(ytPlayers).toHaveLength(0);
      expect(container.querySelector('iframe')).toBeNull();

      fireEvent.click(joinButton());
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const player = ytPlayers[0]!;
      const iframe = container.querySelector('iframe');
      expect(iframe).toBe(player.iframe);

      // onReady debe usar el estado más reciente (no el del render que creó el player)
      rerender(
        <Harness playlist={{ ...ytPlaylist, isPlaying: true, positionSec: 40, updatedAtMs: Date.now() }} />,
      );
      act(() => {
        player.opts.events?.onReady?.();
      });
      expect(player.playVideo).toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.setVolume).toHaveBeenCalledWith(youtubeVolumeFromGain(sliderToGain(0.85)));
      expect(player.unMute).toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
      await act(async () => {
        await Promise.resolve();
      });

      expect(ytPlayers).toHaveLength(1);
      expect(player.destroy).not.toHaveBeenCalled();
      expect(container.querySelector('iframe')).toBe(iframe);
      expect(iframe?.isConnected).toBe(true);

      const bar = screen.getByRole('region', { name: /segundo plano/i });
      fireEvent.click(within(bar).getByRole('button', { name: /desconectar de la playlist/i }));

      expect(player.destroy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('iframe')).toBeNull();
      expect(ytPlayers).toHaveLength(1);
    });

    it('onEnded del iframe avanza la cola aunque esté en segundo plano', async () => {
      installFakeYT();
      const onEnded = vi.fn();
      render(<Harness playlist={ytPlaylist} onEnded={onEnded} />);
      fireEvent.click(joinButton());
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const player = ytPlayers[0]!;

      fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
      act(() => {
        player.opts.events?.onStateChange?.({ data: 0 });
      });

      expect(onEnded).toHaveBeenCalledWith(1);
    });

    it('al desconectar y volver a unirse se crea un player nuevo', async () => {
      installFakeYT();
      render(<Harness playlist={ytPlaylist} />);
      fireEvent.click(joinButton());
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const first = ytPlayers[0]!;

      fireEvent.click(leaveButton());
      expect(first.destroy).toHaveBeenCalledTimes(1);
      expect(document.querySelector('iframe')).toBeNull();

      fireEvent.click(joinButton());
      await waitFor(() => expect(ytPlayers).toHaveLength(2));
      expect(ytPlayers[1]).not.toBe(first);
      expect(document.querySelector('iframe')).toBe(ytPlayers[1]!.iframe);
    });

    it('si la API de YouTube carga tras desconectar, no se crea ningún player', async () => {
      // Sin window.YT: la API queda pendiente hasta onYouTubeIframeAPIReady
      render(<Harness playlist={ytPlaylist} />);
      fireEvent.click(joinButton());
      fireEvent.click(leaveButton());

      installFakeYT();
      await act(async () => {
        window.onYouTubeIframeAPIReady?.();
        await Promise.resolve();
      });

      expect(ytPlayers).toHaveLength(0);
      expect(document.querySelector('iframe')).toBeNull();
    });
  });

  describe('useRoomStore', () => {
    function StoreHarness() {
      const store = useRoomStore();
      return (
        <div>
          <div data-testid="user">{store.user ? store.user.username : 'none'}</div>
          <div data-testid="joined">{String(store.playlistJoined)}</div>
          <div data-testid="auth-error">{store.authError ?? ''}</div>
          <button type="button" onClick={store.joinPlaylist}>
            join-playlist
          </button>
          <button type="button" onClick={store.leavePlaylist}>
            leave-playlist
          </button>
          <button type="button" onClick={() => void store.logout()}>
            logout
          </button>
        </div>
      );
    }

    const sockets: Array<{
      onclose: ((e: { code: number; reason?: string }) => void) | null;
    }> = [];

    function setupStore() {
      sockets.length = 0;
      vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
      vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
      vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
      vi.spyOn(api, 'logout').mockResolvedValue(undefined);

      class MockWebSocket {
        static OPEN = 1;
        readyState = 1;
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: ((e: { code: number; reason?: string }) => void) | null = null;
        send = vi.fn();
        close = vi.fn();
        constructor() {
          sockets.push(this);
          queueMicrotask(() => this.onopen?.());
        }
      }
      vi.stubGlobal('WebSocket', MockWebSocket);
    }

    it('joinPlaylist/leavePlaylist alternan playlistJoined y el logout lo desactiva', async () => {
      setupStore();
      render(<StoreHarness />);
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));
      expect(screen.getByTestId('joined')).toHaveTextContent('false');

      fireEvent.click(screen.getByRole('button', { name: 'join-playlist' }));
      expect(screen.getByTestId('joined')).toHaveTextContent('true');
      fireEvent.click(screen.getByRole('button', { name: 'leave-playlist' }));
      expect(screen.getByTestId('joined')).toHaveTextContent('false');

      fireEvent.click(screen.getByRole('button', { name: 'join-playlist' }));
      expect(screen.getByTestId('joined')).toHaveTextContent('true');
      fireEvent.click(screen.getByRole('button', { name: 'logout' }));

      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('none'));
      expect(screen.getByTestId('joined')).toHaveTextContent('false');
    });

    it('al cerrar sesión a propósito no dice «Tu sesión expiró» aunque el servidor cierre el WS antes de responder', async () => {
      setupStore();
      let finishLogout: () => void = () => undefined;
      vi.spyOn(api, 'logout').mockImplementation(
        () => new Promise<void>((resolve) => {
          finishLogout = resolve;
        }),
      );
      render(<StoreHarness />);
      await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));

      fireEvent.click(screen.getByRole('button', { name: 'logout' }));
      act(() => {
        sockets[sockets.length - 1]!.onclose?.({ code: 4002, reason: 'Session ended' });
      });
      expect(screen.getByTestId('user')).toHaveTextContent('none');
      expect(screen.getByTestId('auth-error')).toHaveTextContent('');

      await act(async () => finishLogout());
      expect(screen.getByTestId('auth-error')).toHaveTextContent('');
    });

    it('si otro dispositivo cierra la sesión (WS 4002) dice que se cerró, no que expiró', async () => {
      setupStore();
      render(<StoreHarness />);
      await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));
      act(() => {
        sockets[sockets.length - 1]!.onclose?.({ code: 4002, reason: 'Session ended' });
      });
      expect(screen.getByTestId('auth-error')).toHaveTextContent(/se cerró/);
    });

    it('la expiración de sesión (WS 4001) desactiva playlistJoined', async () => {
      setupStore();
      render(<StoreHarness />);
      await waitFor(() => expect(sockets.length).toBeGreaterThan(0));
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));

      fireEvent.click(screen.getByRole('button', { name: 'join-playlist' }));
      expect(screen.getByTestId('joined')).toHaveTextContent('true');

      act(() => {
        sockets[sockets.length - 1]!.onclose?.({ code: 4001 });
      });

      expect(screen.getByTestId('user')).toHaveTextContent('none');
      expect(screen.getByTestId('joined')).toHaveTextContent('false');
    });
  });
});
