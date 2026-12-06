import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { useRoomStore } from '../src/state/useRoomStore.js';

describe('useRoomStore chat deletion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends chat:delete and removes the message when the server broadcasts chat:deleted', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([
      { id: 10, channelId: 1, userId: 1, username: 'alex', content: 'a', createdAt: 1 },
      { id: 11, channelId: 1, userId: 1, username: 'alex', content: 'b', createdAt: 2 },
    ]);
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

    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.messagesByChannel[1]).toHaveLength(2));
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));

    act(() => result.current.deleteChatMessage(10));
    expect(sockets[0]!.send).toHaveBeenCalledWith(JSON.stringify({ type: 'chat:delete', messageId: 10 }));

    act(() => {
      sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'chat:deleted', channelId: 1, messageId: 10 }) });
    });
    expect(result.current.messagesByChannel[1]!.map((m) => m.id)).toEqual([11]);
  });
});
