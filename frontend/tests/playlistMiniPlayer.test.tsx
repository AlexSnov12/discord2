import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { PlaylistState } from '../src/types/discord.js';
import { MINI_GEOMETRY_KEY } from '../src/utils/miniPlayerGeometry.js';

// jsdom no trae PointerEvent: basta un MouseEvent con pointerId para los arrastres.
if (typeof window.PointerEvent === 'undefined') {
  class FakePointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  window.PointerEvent = FakePointerEvent as unknown as typeof PointerEvent;
}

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

const px = (el: HTMLElement, name: string) => parseFloat(el.style.getPropertyValue(name));
const geom = (el: HTMLElement) => ({
  x: px(el, '--mini-x'),
  y: px(el, '--mini-y'),
  w: px(el, '--mini-w'),
  h: px(el, '--mini-h'),
});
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
    window.localStorage.removeItem(MINI_GEOMETRY_KEY);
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
    // Ancla: 12 px a la izquierda del borde de las vistas (1200 - 1000 + 12 = 212) y 12 px por
    // encima del composer (800 - 700 + 12 = 112). Vídeo de 320×180 y barra de 32 px encima de eso.
    expect(geom(stage)).toEqual({ x: 1200 - 212 - 320, y: 800 - 112 - 32 - 180, w: 320, h: 180 });
    expect(geom(miniRegion() as HTMLElement)).toEqual(geom(stage));
  });

  describe('movible y redimensionable', () => {
    beforeEach(() => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1200);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    });

    const saveGeom = (x: number, y: number, w: number) =>
      window.localStorage.setItem(MINI_GEOMETRY_KEY, JSON.stringify({ x, y, w }));
    const handle = () => screen.getByRole('slider', { name: /tamaño del mini reproductor/i });
    const drag = (el: HTMLElement, from: [number, number], to: [number, number]) => {
      fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1] });
      fireEvent.pointerMove(el, { pointerId: 1, clientX: to[0], clientY: to[1] });
      fireEvent.pointerUp(el, { pointerId: 1, clientX: to[0], clientY: to[1] });
    };
    const stored = () => JSON.parse(window.localStorage.getItem(MINI_GEOMETRY_KEY) ?? 'null');

    it('arrastrar por la barra lo mueve, lo guarda y nunca se sale de la ventana', () => {
      saveGeom(500, 300, 320);
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      const stage = section(container);
      const bar = miniRegion() as HTMLElement;
      expect(geom(stage)).toMatchObject({ x: 500, y: 300 });

      drag(bar, [600, 500], [500, 450]);
      expect(geom(stage)).toMatchObject({ x: 400, y: 250, w: 320 });
      expect(geom(bar)).toMatchObject({ x: 400, y: 250 });
      expect(stored()).toEqual({ x: 400, y: 250, w: 320 });

      // Muy lejos: se queda pegado al borde (8 px), con la barra dentro.
      drag(bar, [500, 450], [9000, 9000]);
      expect(geom(stage)).toMatchObject({ x: 1200 - 8 - 320, y: 800 - 8 - 32 - 180 });
      drag(bar, [100, 100], [-9000, -9000]);
      expect(geom(stage)).toMatchObject({ x: 8, y: 8 });
    });

    it('los botones de la barra no empiezan un arrastre', () => {
      saveGeom(500, 300, 320);
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      drag(screen.getByRole('button', { name: /ocultar vídeo/i }), [600, 500], [100, 100]);
      expect(stored()).toEqual({ x: 500, y: 300, w: 320 });
      expect(section(container)).toBeTruthy();
    });

    it('si la ventana se achica, se recoloca dentro', () => {
      saveGeom(872, 580, 320);
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(600);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(geom(section(container))).toMatchObject({ x: 800 - 8 - 320, y: 600 - 8 - 32 - 180 });
    });

    it('el tirador redimensiona en 16:9 con mínimo y máximo, y con teclado', () => {
      saveGeom(500, 300, 320);
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      const stage = section(container);

      // Hacia arriba a la izquierda agranda; la esquina inferior derecha del vídeo no se mueve.
      drag(handle(), [500, 300], [400, 300]);
      let g = geom(stage);
      expect(g.w).toBe(420);
      expect(g.h).toBe(Math.round((420 * 9) / 16));
      expect(g.x + g.w).toBe(820);
      expect(stored().w).toBe(420);

      // Máximo: 60 % del ancho de la ventana (1200 × 0,6).
      drag(handle(), [400, 300], [-9000, -9000]);
      g = geom(stage);
      expect(g.w).toBe(720);
      expect(g.h).toBe(405);

      // Mínimo: 200 px.
      drag(handle(), [100, 100], [9000, 9000]);
      g = geom(stage);
      expect(g.w).toBe(200);
      expect(g.h).toBe(Math.round((200 * 9) / 16));

      fireEvent.keyDown(handle(), { key: 'ArrowUp' });
      expect(geom(stage).w).toBe(220);
      fireEvent.keyDown(handle(), { key: '-' });
      expect(geom(stage).w).toBe(200);
      fireEvent.keyDown(handle(), { key: 'End' });
      expect(geom(stage).w).toBe(720);
      expect(handle()).toHaveAttribute('aria-valuenow', '720');
      expect(stored().w).toBe(720);
    });

    it('usa la proporción real del <video> si la conoce', () => {
      saveGeom(500, 100, 300);
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      const video = container.querySelector('video') as HTMLVideoElement;
      Object.defineProperty(video, 'videoWidth', { configurable: true, value: 400 });
      Object.defineProperty(video, 'videoHeight', { configurable: true, value: 300 });
      fireEvent.loadedMetadata(video);
      goToChat();
      expect(geom(section(container))).toMatchObject({ w: 300, h: 225 });
    });

    it('recupera posición y tamaño al volver a mostrarse y tras recargar', () => {
      const first = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      drag(miniRegion() as HTMLElement, [600, 500], [600, 500]);
      fireEvent.keyDown(handle(), { key: 'ArrowUp' });
      const before = geom(section(first.container));

      fireEvent.click(screen.getByRole('button', { name: /volver a la playlist/i }));
      goToChat();
      expect(geom(section(first.container))).toEqual(before);
      first.unmount();

      // Otra sesión de la app: lo lee de localStorage.
      const second = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      expect(geom(section(second.container))).toEqual(before);
    });

    it('mover y redimensionar no recrea el iframe de YouTube', async () => {
      saveGeom(500, 300, 320);
      const { container } = render(<Harness playlist={ytPlaylist} />);
      join();
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const iframe = ytPlayers[0]!.iframe;
      goToChat();

      drag(miniRegion() as HTMLElement, [600, 500], [300, 200]);
      drag(handle(), [300, 200], [250, 150]);
      fireEvent.keyDown(handle(), { key: 'ArrowDown' });

      expect(container.querySelector('iframe')).toBe(iframe);
      expect(ytPlayers).toHaveLength(1);
      expect(ytPlayers[0]!.destroy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /volver a la playlist/i }));
      expect(container.querySelector('iframe')).toBe(iframe);
      expect(section(container)).not.toHaveClass('is-mini');
    });
  });

  describe('sobre otra pantalla completa', () => {
    // jsdom no trae Fullscreen ni Popover API: se simulan con lo mínimo que usa la app.
    let fsElement: Element | null = null;
    let topLayer: HTMLElement[] = [];
    const proto = HTMLElement.prototype as unknown as {
      showPopover?: (this: HTMLElement) => void;
      hidePopover?: (this: HTMLElement) => void;
    };

    // jsdom 27+ oculta en su hoja por defecto todo [popover] que no esté en :popover-open, y la Popover API
    // simulada no puede abrirlo: esta regla de autor lo deja visible, como lo vería el navegador ya abierto.
    let popoverStyle: HTMLStyleElement | null = null;

    beforeEach(() => {
      popoverStyle = document.createElement('style');
      popoverStyle.textContent = '[popover] { display: block; }';
      document.head.append(popoverStyle);
      fsElement = null;
      topLayer = [];
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fsElement });
      proto.showPopover = function (this: HTMLElement) {
        if (this.getAttribute('popover') === null) throw new DOMException('not a popover', 'NotSupportedError');
        topLayer.push(this);
      };
      proto.hidePopover = function (this: HTMLElement) {
        topLayer = topLayer.filter((el) => el !== this);
      };
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1200);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
      window.localStorage.setItem(MINI_GEOMETRY_KEY, JSON.stringify({ x: 500, y: 300, w: 320 }));
    });

    afterEach(() => {
      popoverStyle?.remove();
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      delete proto.showPopover;
      delete proto.hidePopover;
    });

    const setFullscreen = (el: Element | null, event = 'fullscreenchange') => {
      fsElement = el;
      act(() => {
        document.dispatchEvent(new Event(event));
      });
    };

    /** Un elemento ajeno a pantalla completa, como la escena de voz o el cine. */
    const otherStage = () => {
      const el = document.createElement('div');
      el.className = 'stage-area is-fullscreen';
      document.body.append(el);
      return el;
    };

    it('sube vídeo y barra a la top layer (barra encima) sin recrear el iframe; al salir vuelve como estaba', async () => {
      const { container } = render(<Harness playlist={ytPlaylist} />);
      join();
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const iframe = ytPlayers[0]!.iframe;
      goToChat();
      const stage = section(container);
      const bar = miniRegion() as HTMLElement;
      const before = geom(stage);
      expect(stage).not.toHaveAttribute('popover');
      expect(topLayer).toEqual([]);

      const fs = otherStage();
      setFullscreen(fs);

      // La barra se vuelve a montar dentro del elemento a pantalla completa (otro nodo).
      const fsBar = miniRegion() as HTMLElement;
      expect(fsBar).not.toBe(bar);
      expect(stage).toHaveAttribute('popover', 'manual');
      expect(fsBar).toHaveAttribute('popover', 'manual');
      // Orden de apertura = orden de apilado: la barra (con el tirador) queda encima del vídeo.
      expect(topLayer).toEqual([stage, fsBar]);
      expect(stage).toHaveClass('is-mini');
      expect(geom(stage)).toEqual(before);
      expect(container.querySelector('iframe')).toBe(iframe);
      expect(stage.contains(iframe)).toBe(true);
      expect(ytPlayers).toHaveLength(1);
      expect(ytPlayers[0]!.destroy).not.toHaveBeenCalled();

      setFullscreen(null);

      expect(topLayer).toEqual([]);
      expect(stage).not.toHaveAttribute('popover');
      const backBar = miniRegion() as HTMLElement;
      expect(fs.contains(backBar)).toBe(false);
      expect(backBar.parentElement).toBe(stage.parentElement);
      expect(backBar).not.toHaveAttribute('popover');
      expect(stage).toHaveClass('is-mini');
      expect(geom(stage)).toEqual(before);
      expect(container.querySelector('iframe')).toBe(iframe);
      fs.remove();
    });

    it('mover y redimensionar siguen funcionando en pantalla completa', () => {
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      const video = container.querySelector('video');
      goToChat();
      const fs = otherStage();
      setFullscreen(fs, 'webkitfullscreenchange');
      const stage = section(container);
      expect(topLayer).toEqual([stage, miniRegion()]);

      const bar = miniRegion() as HTMLElement;
      fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: 600, clientY: 500 });
      fireEvent.pointerMove(bar, { pointerId: 1, clientX: 500, clientY: 450 });
      fireEvent.pointerUp(bar, { pointerId: 1, clientX: 500, clientY: 450 });
      expect(geom(stage)).toMatchObject({ x: 400, y: 250 });

      fireEvent.keyDown(screen.getByRole('slider', { name: /tamaño del mini reproductor/i }), { key: 'ArrowUp' });
      expect(geom(stage).w).toBe(340);
      expect(geom(stage).h).toBe(Math.round((340 * 9) / 16));
      // Sigue en la top layer y con el mismo <video>.
      expect(topLayer).toEqual([stage, bar]);
      expect(container.querySelector('video')).toBe(video);
      fs.remove();
    });

    it('si ya había pantalla completa al salir de la playlist, entra directo en la top layer', () => {
      const fs = otherStage();
      fsElement = fs;
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      expect(topLayer).toEqual([section(container), miniRegion()]);

      // Volver a la playlist: deja la top layer y el reproductor vuelve a grande.
      fireEvent.click(screen.getByRole('button', { name: /volver a la playlist/i }));
      expect(topLayer).toEqual([]);
      expect(section(container)).not.toHaveAttribute('popover');
      expect(section(container)).not.toHaveClass('is-mini');
      fs.remove();
    });

    it('la barra y el tirador quedan dentro del elemento a pantalla completa y fuera de todo inert', async () => {
      // Blink deja inert todo lo que no desciende del elemento a pantalla completa, aunque
      // esté en la top layer: la barra tiene que vivir dentro para recibir clics.
      const { container } = render(<Harness playlist={ytPlaylist} />);
      join();
      await waitFor(() => expect(ytPlayers).toHaveLength(1));
      const iframe = ytPlayers[0]!.iframe;
      goToChat();
      const fs = otherStage();
      setFullscreen(fs);

      const bar = miniRegion() as HTMLElement;
      const handle = screen.getByRole('slider', { name: /tamaño del mini reproductor/i });
      expect(fs.contains(bar)).toBe(true);
      expect(fs.contains(handle)).toBe(true);
      expect(bar.closest('[inert]')).toBeNull();
      expect(handle.closest('[inert]')).toBeNull();
      for (const button of within(bar).getAllByRole('button')) {
        expect(fs.contains(button)).toBe(true);
      }
      // El vídeo no se movió: sigue en su sección (inert a propósito) y es el mismo iframe.
      const stage = section(container);
      expect(fs.contains(stage)).toBe(false);
      expect(stage.contains(iframe)).toBe(true);
      expect(container.querySelector('iframe')).toBe(iframe);
      expect(ytPlayers).toHaveLength(1);

      // Y responde: arrastrar, redimensionar y los botones.
      fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: 600, clientY: 500 });
      fireEvent.pointerMove(bar, { pointerId: 1, clientX: 550, clientY: 450 });
      fireEvent.pointerUp(bar, { pointerId: 1, clientX: 550, clientY: 450 });
      expect(geom(stage)).toMatchObject({ x: 450, y: 250 });
      fireEvent.keyDown(handle, { key: 'ArrowUp' });
      expect(geom(stage).w).toBe(340);
      fireEvent.click(within(bar).getByRole('button', { name: /ocultar vídeo/i }));
      expect(miniRegion()).toBeNull();
      expect(fs.querySelector('.playlist-mini-player')).toBeNull();
      expect(container.querySelector('iframe')).toBe(iframe);
      fs.remove();
    });

    it('si lo que está a pantalla completa es un <video> suelto, la barra se queda en su sitio', () => {
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      const fsVideo = document.createElement('video');
      document.body.append(fsVideo);
      setFullscreen(fsVideo);
      const bar = miniRegion() as HTMLElement;
      expect(fsVideo.contains(bar)).toBe(false);
      expect(bar.parentElement).toBe(section(container).parentElement);
      fsVideo.remove();
    });

    it('sin pantalla completa o sin Popover API no toca el apilado', () => {
      const { container } = render(<Harness playlist={mp4Playlist} />);
      join();
      goToChat();
      expect(section(container)).not.toHaveAttribute('popover');

      delete proto.showPopover;
      delete proto.hidePopover;
      fireEvent.click(screen.getByRole('button', { name: /volver a la playlist/i }));
      goToChat();
      const fs = otherStage();
      setFullscreen(fs);
      expect(section(container)).not.toHaveAttribute('popover');
      expect(section(container)).toHaveClass('is-mini');
      fs.remove();
    });
  });
});
