import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { PlaylistState } from '../src/types/discord.js';

const track = (id: number, title: string) => ({ id, url: `https://cdn.example.com/${title}.mp3`, title });

function makeState(order: number[], currentId: number, extra: Partial<PlaylistState> = {}): PlaylistState {
  const all: Record<number, string> = { 1: 'Alfa', 2: 'Beta', 3: 'Gamma' };
  return {
    queue: order.map((id) => track(id, all[id]!)),
    currentIndex: order.indexOf(currentId),
    isPlaying: true,
    positionSec: 30,
    updatedAtMs: 1_000_000,
    ...extra,
  };
}

function renderPanel(playlist: PlaylistState, onMove = vi.fn()) {
  const ui = (pl: PlaylistState) => (
    <PlaylistPanel
      playlist={pl}
      error={null}
      joined
      onJoin={vi.fn()}
      onLeave={vi.fn()}
      onAdd={vi.fn()}
      onControl={vi.fn()}
      onRemove={vi.fn()}
      onMove={onMove}
    />
  );
  const utils = render(ui(playlist));
  return { ...utils, onMove, rerenderWith: (pl: PlaylistState) => utils.rerender(ui(pl)) };
}

const itemOf = (title: string) => screen.getByText(title, { selector: 'strong' }).closest('li')!;
const titles = () => screen.getAllByRole('listitem').map((li) => li.querySelector('strong')?.textContent);

/** jsdom no calcula layout: cada fila mide 40px y la lista empieza en y = 0. */
function mockRowLayout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const list = this.closest('ul');
    let top = 0;
    let height = 0;
    if (this instanceof HTMLLIElement && list) {
      top = Array.from(list.children).indexOf(this) * 40;
      height = 40;
    } else if (this instanceof HTMLUListElement) {
      height = this.children.length * 40;
    }
    return { top, bottom: top + height, height, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
  });
}

/** Evento de puntero con las propiedades que lee el arrastre (jsdom no las rellena todas). */
function firePointer(type: string, target: Element | Window, clientY: number, pointerType = 'mouse') {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  fireEvent(target, event);
}

function drag(handle: Element, fromY: number, toY: number) {
  firePointer('pointerdown', handle, fromY);
  firePointer('pointermove', window, toY);
}

describe('Reordenar la cola de la playlist', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
    // Movimiento reducido: la pista cae en su hueco sin la animación de 160ms.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }));
    mockRowLayout();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('las flechas sobre el asa mueven la pista y la cola se reordena al momento', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    const handle = screen.getByRole('button', { name: /Mover Beta/ });
    handle.focus();
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(onMove).toHaveBeenLastCalledWith(2, 0);
    // Orden optimista mientras llega la confirmación del servidor.
    expect(titles()).toEqual(['Beta', 'Alfa', 'Gamma']);
    expect(screen.getByRole('button', { name: /Mover Beta/ })).toHaveFocus();

    // En el primer puesto no se puede subir más.
    fireEvent.keyDown(screen.getByRole('button', { name: /Mover Beta/ }), { key: 'ArrowUp' });
    expect(onMove).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole('button', { name: /Mover Beta/ }), { key: 'End' });
    expect(onMove).toHaveBeenLastCalledWith(2, 2);
    expect(titles()).toEqual(['Alfa', 'Gamma', 'Beta']);
  });

  it('al arrastrar hacia abajo las demás pistas se apartan en vivo y al soltar se envía el índice final', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    drag(itemOf('Alfa').querySelector('.queue-handle')!, 20, 105);
    expect(itemOf('Alfa')).toHaveClass('is-lifted');
    expect(itemOf('Alfa').style.transform).toBe('translate3d(0, 85px, 0)');
    // Alfa ya pasó la mitad de Gamma: Beta y Gamma suben una fila.
    expect(itemOf('Beta').style.transform).toBe('translate3d(0, -40px, 0)');
    expect(itemOf('Gamma').style.transform).toBe('translate3d(0, -40px, 0)');

    firePointer('pointerup', window, 105);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(1, 2);
    expect(titles()).toEqual(['Beta', 'Gamma', 'Alfa']);
    expect(itemOf('Alfa')).not.toHaveClass('is-lifted');
    expect(itemOf('Alfa').style.transform).toBe('');
    expect(itemOf('Beta').style.transform).toBe('');
  });

  it('arrastrar hacia arriba pasando la mitad de una pista la coloca antes', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    drag(itemOf('Gamma').querySelector('.queue-handle')!, 100, 15);
    expect(itemOf('Alfa').style.transform).toBe('translate3d(0, 40px, 0)');
    expect(itemOf('Beta').style.transform).toBe('translate3d(0, 40px, 0)');
    firePointer('pointerup', window, 15);
    expect(onMove).toHaveBeenCalledWith(3, 0);
  });

  it('soltar sin pasar la mitad de la vecina no envía nada', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    drag(itemOf('Alfa').querySelector('.queue-handle')!, 20, 35);
    expect(itemOf('Beta').style.transform).toBe('');
    firePointer('pointerup', window, 35);
    expect(onMove).not.toHaveBeenCalled();
    expect(titles()).toEqual(['Alfa', 'Beta', 'Gamma']);
  });

  it('Escape cancela el arrastre y todo vuelve a su sitio', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    drag(itemOf('Alfa').querySelector('.queue-handle')!, 20, 105);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onMove).not.toHaveBeenCalled();
    expect(itemOf('Alfa')).not.toHaveClass('is-lifted');
    expect(itemOf('Gamma').style.transform).toBe('');
    // Soltar después ya no hace nada.
    firePointer('pointerup', window, 105);
    expect(onMove).not.toHaveBeenCalled();
  });

  it('un clic sin mover selecciona la canción; arrastrar desde la fila no la selecciona', () => {
    const onControl = vi.fn();
    render(
      <PlaylistPanel
        playlist={makeState([1, 2, 3], 1)}
        error={null}
        joined
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        onAdd={vi.fn()}
        onControl={onControl}
        onRemove={vi.fn()}
        onMove={vi.fn()}
      />,
    );
    const select = itemOf('Gamma').querySelector('.queue-select')!;
    firePointer('pointerdown', select, 100);
    firePointer('pointerup', window, 101);
    fireEvent.click(select);
    expect(onControl).toHaveBeenCalledWith('select', { index: 2 });

    onControl.mockClear();
    drag(select, 100, 15);
    firePointer('pointerup', window, 15);
    fireEvent.click(select);
    expect(onControl).not.toHaveBeenCalled();
  });

  it('en táctil solo se arrastra desde el asa', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    firePointer('pointerdown', itemOf('Alfa').querySelector('.queue-select')!, 20, 'touch');
    firePointer('pointermove', window, 105, 'touch');
    expect(itemOf('Alfa')).not.toHaveClass('is-lifted');
    firePointer('pointerup', window, 105, 'touch');
    expect(onMove).not.toHaveBeenCalled();
  });

  it('la cola muestra la carátula de los vídeos de YouTube', () => {
    renderPanel({
      queue: [
        { id: 1, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Con carátula' },
        { id: 2, url: 'https://cdn.example.com/a.mp3', title: 'Sin carátula' },
      ],
      currentIndex: -1,
      isPlaying: false,
      positionSec: 0,
      updatedAtMs: 0,
    });
    expect(itemOf('Con carátula').querySelector('.queue-thumb img')).toHaveAttribute(
      'src',
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
    );
    expect(itemOf('Sin carátula').querySelector('.queue-thumb img')).toBeNull();
  });

  it('el buscador filtra la cola por título sin importar tildes y desactiva el arrastre', () => {
    renderPanel({
      queue: [
        { id: 1, url: 'https://cdn.example.com/1.mp3', title: 'Queen - Bohemian Rhapsody', addedBy: 'ana' },
        { id: 2, url: 'https://cdn.example.com/2.mp3', title: 'Rosalía - Malamente' },
        { id: 3, url: 'https://cdn.example.com/3.mp3', title: 'Queen - Under Pressure' },
      ],
      currentIndex: 0,
      isPlaying: false,
      positionSec: 0,
      updatedAtMs: 0,
    });
    const input = screen.getByRole('searchbox', { name: /Buscar en la cola/ });

    fireEvent.change(input, { target: { value: 'rosalia' } });
    expect(titles()).toEqual(['Rosalía - Malamente']);
    // Conserva su número real en la cola y no se puede arrastrar mientras se filtra.
    expect(itemOf('Rosalía - Malamente').querySelector('.queue-index')).toHaveTextContent('2');
    expect(screen.queryByRole('button', { name: /^Mover/ })).toBeNull();

    fireEvent.change(input, { target: { value: 'pressure queen' } });
    expect(titles()).toEqual(['Queen - Under Pressure']);

    fireEvent.change(input, { target: { value: 'nada de nada' } });
    expect(screen.getByText('Sin coincidencias')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(titles()).toHaveLength(3);
  });

  it('reordenar (estado nuevo, misma pista) no remonta el audio ni lo recarga', () => {
    const { rerenderWith } = renderPanel(makeState([1, 2, 3], 2));
    const audio = document.querySelector('audio');
    expect(audio).not.toBeNull();
    const src = audio!.getAttribute('src');
    const loadSpy = HTMLMediaElement.prototype.load as unknown as ReturnType<typeof vi.fn>;
    const playCalls = (HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    // Beta (sonando) pasa de índice 1 a 2; objetos completamente nuevos, mismo reloj de reproducción.
    rerenderWith(makeState([1, 3, 2], 2));

    expect(document.querySelector('audio')).toBe(audio);
    expect(audio!.getAttribute('src')).toBe(src);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(
      (HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBe(playCalls);
    expect(screen.getAllByRole('listitem').map((li) => li.querySelector('strong')?.textContent)).toEqual([
      'Alfa',
      'Gamma',
      'Beta',
    ]);
  });

  it('cuando el servidor confirma el orden la cola sigue igual (sin saltos)', () => {
    const { onMove, rerenderWith } = renderPanel(makeState([1, 2, 3], 1));
    fireEvent.keyDown(screen.getByRole('button', { name: /Mover Gamma/ }), { key: 'Home' });
    expect(onMove).toHaveBeenCalledWith(3, 0);
    expect(titles()).toEqual(['Gamma', 'Alfa', 'Beta']);
    rerenderWith(makeState([3, 1, 2], 1));
    expect(titles()).toEqual(['Gamma', 'Alfa', 'Beta']);
    // Si otra persona cambia la cola, manda el servidor.
    rerenderWith(makeState([2, 1, 3], 1));
    expect(titles()).toEqual(['Beta', 'Alfa', 'Gamma']);
  });

  describe('useRoomStore.movePlaylistItem', () => {
    const sockets: Array<{ send: ReturnType<typeof vi.fn> }> = [];

    function StoreHarness() {
      const store = useRoomStore();
      return (
        <div>
          <div data-testid="user">{store.user ? store.user.username : 'none'}</div>
          <button type="button" onClick={() => store.movePlaylistItem(7, 2)}>
            mover
          </button>
        </div>
      );
    }

    beforeEach(() => {
      sockets.length = 0;
      vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
      vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
      vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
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
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('envía playlist:move con itemId y toIndex', async () => {
      render(<StoreHarness />);
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));
      await waitFor(() => expect(sockets.length).toBeGreaterThan(0));

      fireEvent.click(screen.getByRole('button', { name: 'mover' }));

      const sent = sockets[sockets.length - 1]!.send.mock.calls.map((c) => JSON.parse(String(c[0])));
      expect(sent).toContainEqual({ type: 'playlist:move', itemId: 7, toIndex: 2 });
    });
  });
});
