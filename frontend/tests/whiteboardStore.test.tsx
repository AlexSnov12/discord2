import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { api } from '../src/api/client.js';
import { useRoomStore, type WhiteboardWsMessage } from '../src/state/useRoomStore.js';

const received: WhiteboardWsMessage[] = [];

function Harness() {
  const store = useRoomStore();
  useEffect(() => store.subscribeWhiteboard((m) => received.push(m)), [store.subscribeWhiteboard]);
  return (
    <div>
      <span data-testid="ws">{store.wsStatus}</span>
      <span data-testid="app-err">{store.appError ?? 'none'}</span>
      <button type="button" onClick={() => store.sendWhiteboard({ type: 'whiteboard:join' })}>
        join
      </button>
    </div>
  );
}

describe('useRoomStore whiteboard channel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    received.length = 0;
  });

  it('routes whiteboard messages and their errors to the panel, not to the global error banner', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'ana', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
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

    render(<Harness />);
    // Wait for the socket itself, not only the status text: under load (full suite, scripts/publicar.sh)
    // the assertion could run before the mock socket was registered.
    await waitFor(() => {
      expect(sockets.length).toBeGreaterThan(0);
      expect(screen.getByTestId('ws')).toHaveTextContent('connected');
    });
    const socket = sockets[sockets.length - 1]!;

    act(() => screen.getByRole('button', { name: 'join' }).click());
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'whiteboard:join' }));

    act(() => {
      socket.onmessage?.({ data: JSON.stringify({ type: 'whiteboard:snapshot', elements: [] }) });
      socket.onmessage?.({
        data: JSON.stringify({ type: 'error', code: 'INVALID_ACTION', requestType: 'whiteboard:update', message: 'full' }),
      });
    });
    expect(received.map((m) => m.type)).toEqual(['whiteboard:snapshot', 'error']);
    expect(screen.getByTestId('app-err')).toHaveTextContent('none');
  });
});
