import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { useRoomStore } from '../src/state/useRoomStore.js';

/** The server only sends mentions and calls to the phone while no screen of the user says it is on view. */
describe('store: tells the server whether this screen is on view', () => {
  class MockWebSocket {
    static OPEN = 1;
    static sockets: MockWebSocket[] = [];
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number }) => void) | null = null;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      MockWebSocket.sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    emit(data: unknown) {
      act(() => this.onmessage?.({ data: JSON.stringify(data) }));
    }
  }
  const sent = (s: MockWebSocket) =>
    s.send.mock.calls.map((c) => JSON.parse(String(c[0])) as { type: string; visible?: boolean }).filter((m) => m.type === 'client:visibility');
  const setHidden = (hidden: boolean) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('says so on connect (hello) and on every change', async () => {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    const socket = MockWebSocket.sockets.at(-1)!;

    socket.emit({ type: 'hello', user: { id: 1, username: 'alex' } });
    expect(sent(socket)).toEqual([{ type: 'client:visibility', visible: true }]);

    setHidden(true);
    setHidden(false);
    expect(sent(socket).map((m) => m.visible)).toEqual([true, false, true]);
  });
});
