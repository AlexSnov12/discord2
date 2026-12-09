import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { PlaylistState } from '../src/types/discord.js';

const track = (id: number, title: string) => ({ id, url: `https://cdn.example.com/${title}.mp3`, title });

function makeState(titles: string[]): PlaylistState {
  return {
    queue: titles.map((t, i) => track(i + 1, t)),
    currentIndex: titles.length > 0 ? 0 : -1,
    isPlaying: false,
    positionSec: 0,
    updatedAtMs: 1_000_000,
  };
}

function renderPanel(playlist: PlaylistState, onShuffle?: () => void) {
  return render(
    <PlaylistPanel
      playlist={playlist}
      error={null}
      joined
      onJoin={vi.fn()}
      onLeave={vi.fn()}
      onAdd={vi.fn()}
      onControl={vi.fn()}
      onRemove={vi.fn()}
      onMove={vi.fn()}
      onShuffle={onShuffle}
    />,
  );
}

describe('Revolver la cola', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  });

  it('el botón Revolver llama a onShuffle (disponible para cualquier miembro)', () => {
    const onShuffle = vi.fn();
    renderPanel(makeState(['Alfa', 'Beta', 'Gamma']), onShuffle);
    fireEvent.click(screen.getByRole('button', { name: 'Revolver la cola' }));
    expect(onShuffle).toHaveBeenCalledTimes(1);
  });

  it('no aparece con menos de dos canciones ni sin onShuffle', () => {
    const { unmount } = renderPanel(makeState(['Alfa']), vi.fn());
    expect(screen.queryByRole('button', { name: 'Revolver la cola' })).toBeNull();
    unmount();
    renderPanel(makeState(['Alfa', 'Beta']));
    expect(screen.queryByRole('button', { name: 'Revolver la cola' })).toBeNull();
  });

  describe('useRoomStore.shufflePlaylist', () => {
    const sockets: Array<{ send: ReturnType<typeof vi.fn> }> = [];

    function StoreHarness() {
      const store = useRoomStore();
      return (
        <div>
          <div data-testid="user">{store.user ? store.user.username : 'none'}</div>
          <button type="button" onClick={() => store.shufflePlaylist()}>
            revolver
          </button>
        </div>
      );
    }

    beforeEach(() => {
      sockets.length = 0;
      vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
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

    it('envía playlist:shuffle', async () => {
      render(<StoreHarness />);
      await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('alex'));
      await waitFor(() => expect(sockets.length).toBeGreaterThan(0));

      fireEvent.click(screen.getByRole('button', { name: 'revolver' }));

      const sent = sockets[sockets.length - 1]!.send.mock.calls.map((c) => JSON.parse(String(c[0])));
      expect(sent).toContainEqual({ type: 'playlist:shuffle' });
    });
  });
});
