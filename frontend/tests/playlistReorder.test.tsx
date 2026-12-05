import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, createEvent, waitFor } from '@testing-library/react';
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

/** jsdom no tiene DragEvent: se inyecta clientY a mano (los rects de jsdom son 0). */
function fireDrag(type: 'dragOver' | 'drop', el: Element, clientY: number) {
  const event = createEvent[type](el);
  Object.defineProperty(event, 'clientY', { value: clientY });
  fireEvent(el, event);
}

describe('Reordenar la cola de la playlist', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  });

  it('los botones Subir/Bajar llaman a onMove con el índice final y se deshabilitan en los extremos', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    expect(screen.getByRole('button', { name: 'Subir Alfa' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Bajar Gamma' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Bajar Alfa' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Subir Gamma' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Subir Beta' }));
    expect(onMove).toHaveBeenLastCalledWith(2, 0);
    fireEvent.click(screen.getByRole('button', { name: 'Bajar Beta' }));
    expect(onMove).toHaveBeenLastCalledWith(2, 2);
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it('arrastrar hacia abajo calcula el índice final (slot - 1) y muestra el indicador', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    fireEvent.dragStart(itemOf('Alfa'));
    // Mitad inferior de Gamma (clientY > punto medio 0): hueco 3 -> índice final 2.
    fireDrag('dragOver', itemOf('Gamma'), 100);
    expect(itemOf('Gamma')).toHaveClass('drop-after');
    fireDrag('drop', itemOf('Gamma'), 100);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(1, 2);
    expect(itemOf('Gamma')).not.toHaveClass('drop-after');
  });

  it('arrastrar hacia arriba y soltar sobre la mitad superior inserta antes', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    fireEvent.dragStart(itemOf('Gamma'));
    fireDrag('dragOver', itemOf('Alfa'), 0);
    expect(itemOf('Alfa')).toHaveClass('drop-before');
    fireDrag('drop', itemOf('Alfa'), 0);
    expect(onMove).toHaveBeenCalledWith(3, 0);
  });

  it('soltar en su misma posición no envía nada', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));

    // Alfa justo antes de Beta (hueco 1) = índice final 0 = misma posición.
    fireEvent.dragStart(itemOf('Alfa'));
    fireDrag('dragOver', itemOf('Beta'), 0);
    expect(itemOf('Beta')).not.toHaveClass('drop-before');
    fireDrag('drop', itemOf('Beta'), 0);
    // Y justo después de sí misma.
    fireEvent.dragStart(itemOf('Alfa'));
    fireDrag('drop', itemOf('Alfa'), 100);
    expect(onMove).not.toHaveBeenCalled();
  });

  it('soltar tras otra pista que está inmediatamente debajo usa slot - 1', () => {
    const { onMove } = renderPanel(makeState([1, 2, 3], 1));
    fireEvent.dragStart(itemOf('Alfa'));
    fireDrag('drop', itemOf('Beta'), 100); // hueco 2 -> final 1
    expect(onMove).toHaveBeenCalledWith(1, 1);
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
