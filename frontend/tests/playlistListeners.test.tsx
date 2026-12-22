import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { PlaylistListeners } from '../src/components/PlaylistListeners.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { PlaylistState, PresenceUser } from '../src/types/discord.js';

class MockWebSocket {
  static OPEN = 1;
  static sockets: MockWebSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason?: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    MockWebSocket.sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }));
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    act(() => this.onclose?.({ code, reason }));
  }
  sent() {
    return this.send.mock.calls.map((c) => JSON.parse(c[0] as string) as Record<string, unknown>);
  }
}

async function setupStore() {
  MockWebSocket.sockets = [];
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
  vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
  vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
  vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
  const hook = renderHook(() => useRoomStore());
  await waitFor(() => expect(hook.result.current.wsStatus).toBe('connected'));
  return { ...hook, socket: () => MockWebSocket.sockets[MockWebSocket.sockets.length - 1]! };
}

const listeningMessages = (s: MockWebSocket) => s.sent().filter((m) => m.type === 'playlist:listening');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useRoomStore › playlist:listening', () => {
  it('avisa al servidor al unirse y al salir de la reproducción', async () => {
    const { result, socket } = await setupStore();
    expect(listeningMessages(socket()).some((m) => m.listening === true)).toBe(false);

    act(() => result.current.joinPlaylist());
    expect(listeningMessages(socket()).at(-1)).toEqual({ type: 'playlist:listening', listening: true });

    act(() => result.current.leavePlaylist());
    expect(listeningMessages(socket()).at(-1)).toEqual({ type: 'playlist:listening', listening: false });
  });

  it('lo reenvía al reconectar si seguía unido, y no si había salido', async () => {
    const { result, socket } = await setupStore();
    act(() => result.current.joinPlaylist());
    socket().drop();
    await waitFor(() => expect(MockWebSocket.sockets).toHaveLength(2), { timeout: 3000 });
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    expect(listeningMessages(socket())).toEqual([{ type: 'playlist:listening', listening: true }]);

    act(() => result.current.leavePlaylist());
    socket().drop();
    await waitFor(() => expect(MockWebSocket.sockets).toHaveLength(3), { timeout: 3000 });
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    expect(listeningMessages(socket()).some((m) => m.listening === true)).toBe(false);
  });

  it('lee playlistListening de presence:state', async () => {
    const { result, socket } = await setupStore();
    socket().emit({
      type: 'presence:state',
      users: [
        { id: 1, username: 'alex', role: 'member', avatarUrl: null, voiceChannelId: null, playlistListening: true },
        { id: 2, username: 'beto', role: 'member', avatarUrl: null, voiceChannelId: null, playlistListening: false },
      ],
    });
    expect(result.current.onlineUsers.filter((u) => u.playlistListening).map((u) => u.username)).toEqual(['alex']);
  });
});

const ana: PresenceUser = { userId: 1, username: 'ana', playlistListening: true };
const beto: PresenceUser = { userId: 2, username: 'beto', avatarUrl: '/api/avatars/2', playlistListening: true };

describe('PlaylistListeners', () => {
  const trigger = () => screen.getByRole('button', { name: /escuchando/i });

  it('muestra el número y despliega la lista de quién escucha', () => {
    render(<PlaylistListeners listeners={[ana, beto]} />);
    expect(trigger()).toHaveAccessibleName(/2 personas escuchando la playlist/i);
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(within(trigger()).getByText('2')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /quién escucha/i })).toBeNull();

    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByRole('region', { name: /quién escucha/i });
    expect(trigger()).toHaveAttribute('aria-controls', panel.id);
    expect(within(panel).getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('ana'), expect.stringContaining('beto')]),
    );

    // Escape cierra y devuelve el foco al botón.
    fireEvent.keyDown(panel, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: /quién escucha/i })).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('sin nadie unido muestra un estado vacío', () => {
    render(<PlaylistListeners listeners={[]} />);
    expect(trigger()).toHaveAccessibleName(/0 personas/i);
    fireEvent.click(trigger());
    const panel = screen.getByRole('region', { name: /quién escucha/i });
    expect(within(panel).getByText(/nadie en la pista/i)).toBeInTheDocument();
  });

  it('se cierra al pulsar fuera', () => {
    render(
      <div>
        <PlaylistListeners listeners={[ana]} />
        <p>fuera</p>
      </div>,
    );
    fireEvent.click(trigger());
    fireEvent.mouseDown(screen.getByText('fuera'));
    expect(screen.queryByRole('region', { name: /quién escucha/i })).toBeNull();
  });

  it('aparece en la cabecera de la playlist', () => {
    const playlist: PlaylistState = { queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: Date.now() };
    render(
      <PlaylistPanel
        playlist={playlist}
        error={null}
        onAdd={vi.fn()}
        onControl={vi.fn()}
        onRemove={vi.fn()}
        onMove={vi.fn()}
        joined={false}
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        listeners={[ana]}
      />,
    );
    const header = document.querySelector('.stage-header') as HTMLElement;
    expect(within(header).getByRole('button', { name: /1 persona escuchando/i })).toBeInTheDocument();
  });
});
