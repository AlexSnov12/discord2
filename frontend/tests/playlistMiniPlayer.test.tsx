import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { PlaylistState } from '../src/types/discord.js';

function makePlaylist(url: string, title: string, extra: Partial<PlaylistState> = {}): PlaylistState {
  return {
    queue: [{ id: 1, url, title }],
    currentIndex: 0,
    isPlaying: true,
    positionSec: 0,
    updatedAtMs: Date.now(),
    ...extra,
  };
}

const ytPlaylist = makePlaylist('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'Video YT');
const mp4Playlist = makePlaylist('https://cdn.example.com/clip.mp4', 'Clip MP4');
const mp3Playlist = makePlaylist('https://cdn.example.com/song.mp3', 'Canción MP3');
const emptyPlaylist: PlaylistState = { ...mp3Playlist, queue: [], currentIndex: -1 };

/** Réplica mínima de App.tsx: misma condición de montaje y misma posición en el árbol. */
function Harness({ playlist }: { playlist: PlaylistState }) {
  const [view, setView] = useState<'playlist' | 'chat'>('playlist');
  const [joined, setJoined] = useState(false);
  return (
    <div className="stage-body">
      <button type="button" onClick={() => setView('chat')}>
        Ir al chat
      </button>
      {view === 'chat' && (
        <div data-testid="chat">
          <form className="chat-composer">composer</form>
        </div>
      )}
      {(view === 'playlist' || joined) && (
        <PlaylistPanel
          playlist={playlist}
          error={null}
          onAdd={vi.fn()}
          onControl={vi.fn()}
          onRemove={vi.fn()}
          onMove={vi.fn()}
          joined={joined}
          onJoin={() => setJoined(true)}
          onLeave={() => setJoined(false)}
          background={view !== 'playlist'}
          onOpen={() => setView('playlist')}
        />
      )}
    </div>
  );
}

const ytPlayers: FakePlayer[] = [];

class FakePlayer {
  iframe = document.createElement('iframe');
  opts: { events?: { onReady?: () => void } };
  destroy = vi.fn(() => this.iframe.remove());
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
    (el as HTMLElement).replaceWith(this.iframe);
    ytPlayers.push(this);
  }
}

const section = (container: HTMLElement) => container.querySelector('.panel-stage') as HTMLElement;
const miniRegion = () => screen.queryByRole('region', { name: /mini reproductor/i });
const goToChat = () => fireEvent.click(screen.getByRole('button', { name: /ir al chat/i }));
const join = () => fireEvent.click(screen.getByRole('button', { name: /unirse a la reproducción/i }));

describe('Mini reproductor de la playlist', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    ytPlayers.length = 0;
    window.YT = { Player: FakePlayer as unknown as NonNullable<Window['YT']>['Player'] };
  });

  afterEach(() => {
    delete window.YT;
  });

  it('aparece al salir con un vídeo de YouTube y vuelve a grande sin recrear el iframe', async () => {
    const { container } = render(<Harness playlist={ytPlaylist} />);
    join();
    await waitFor(() => expect(ytPlayers).toHaveLength(1));
    const player = ytPlayers[0]!;
    const iframe = player.iframe;
    expect(miniRegion()).toBeNull();
    expect(section(container)).not.toHaveClass('is-mini');

    goToChat();
    await act(async () => {
      await Promise.resolve();
    });

    const stage = section(container);
    expect(stage).toHaveClass('is-background', 'is-mini');
    // El vídeo sigue en el mismo nodo, dentro de la misma sección (no se movió ni se recreó).
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(stage.contains(iframe)).toBe(true);
    expect(ytPlayers).toHaveLength(1);
    expect(player.destroy).not.toHaveBeenCalled();
    // La sección sigue inert: un clic en el vídeo no lo pausa solo aquí.
    expect(stage).toHaveAttribute('inert');

    const mini = miniRegion() as HTMLElement;
    expect(within(mini).getByText('Video YT')).toBeInTheDocument();
    expect(stage.contains(mini)).toBe(false);

    fireEvent.click(within(mini).getByRole('button', { name: /volver a la playlist/i }));

    expect(section(container)).toBe(stage);
    expect(stage).not.toHaveClass('is-mini');
    expect(stage).not.toHaveClass('is-background');
    expect(container.querySelector('iframe')).toBe(iframe);
    expect(ytPlayers).toHaveLength(1);
    expect(player.destroy).not.toHaveBeenCalled();
    expect(miniRegion()).toBeNull();
  });

  it('con un <video> directo conserva el mismo elemento', () => {
    const { container } = render(<Harness playlist={mp4Playlist} />);
    join();
    const video = container.querySelector('video') as HTMLVideoElement;

    goToChat();
    expect(section(container)).toHaveClass('is-mini');
    expect(miniRegion()).not.toBeNull();
    expect(container.querySelector('video')).toBe(video);

    fireEvent.click(screen.getByRole('button', { name: /volver a la playlist/i }));
    expect(section(container)).not.toHaveClass('is-mini');
    expect(container.querySelector('video')).toBe(video);
  });

  it.each([
    ['audio directo', mp3Playlist, false],
    ['relay solo audio', ytPlaylist, true],
    ['cola vacía', emptyPlaylist, false],
  ])('no aparece sin vídeo (%s)', (_name, playlist, relay) => {
    const { container } = render(<Harness playlist={playlist} />);
    if (relay) fireEvent.click(screen.getByLabelText(/modo solo audio/i));
    join();
    goToChat();

    expect(section(container)).toHaveClass('is-background');
    expect(section(container)).not.toHaveClass('is-mini');
    expect(miniRegion()).toBeNull();
    // La barra de segundo plano sigue ahí.
    expect(screen.getByRole('region', { name: /segundo plano/i })).toBeInTheDocument();
  });

  it('no aparece si no se unió a la reproducción', () => {
    const { container } = render(<Harness playlist={mp4Playlist} />);
    goToChat();
    expect(section(container)).toBeNull();
    expect(miniRegion()).toBeNull();
  });

  it('«Ocultar vídeo» deja la música sonando y se puede volver a mostrar', () => {
    const { container } = render(<Harness playlist={mp4Playlist} />);
    join();
    const video = container.querySelector('video') as HTMLVideoElement;
    goToChat();

    fireEvent.click(screen.getByRole('button', { name: /ocultar vídeo/i }));
    expect(miniRegion()).toBeNull();
    expect(section(container)).toHaveClass('is-background');
    expect(section(container)).not.toHaveClass('is-mini');
    expect(container.querySelector('video')).toBe(video);
    expect(video.isConnected).toBe(true);

    const bar = screen.getByRole('region', { name: /segundo plano/i });
    fireEvent.click(within(bar).getByRole('button', { name: /mostrar vídeo/i }));
    expect(section(container)).toHaveClass('is-mini');
    expect(container.querySelector('video')).toBe(video);
  });

  it('al volver a la playlist se olvida «Ocultar vídeo»', () => {
    const { container } = render(<Harness playlist={mp4Playlist} />);
    join();
    goToChat();
    fireEvent.click(screen.getByRole('button', { name: /ocultar vídeo/i }));
    fireEvent.click(screen.getByRole('button', { name: /abrir playlist/i }));
    goToChat();
    expect(section(container)).toHaveClass('is-mini');
  });

  it('se coloca encima del composer del chat, dentro del área de vistas', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1200);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    const rect = (top: number, bottom: number, right: number) =>
      ({ top, bottom, right, left: 0, width: right, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('stage-body')) return rect(56, 800, 1000);
      if (this.classList.contains('chat-composer')) return rect(700, 760, 1000);
      if (this.classList.contains('playlist-mini-bar')) return rect(760, 800, 1000);
      return rect(0, 0, 0);
    });

    const { container } = render(<Harness playlist={mp4Playlist} />);
    join();
    goToChat();

    const stage = section(container);
    // bottom = 800 - 700 (borde superior del composer) + 12; right = 1200 - 1000 + 12.
    expect(stage.style.getPropertyValue('--float-bottom')).toBe('112px');
    expect(stage.style.getPropertyValue('--float-right')).toBe('212px');
    expect((miniRegion() as HTMLElement).style.getPropertyValue('--float-bottom')).toBe('112px');
  });
});
