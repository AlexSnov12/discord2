import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';
import { api, ApiError } from '../src/api/client.js';
import { clearChatDrafts } from '../src/state/chatDrafts.js';
import { mergeHistory, useRoomStore } from '../src/state/useRoomStore.js';
import type { ChatMessage } from '../src/types/discord.js';

const general = { id: 1, name: 'general', type: 'text' as const };
const random = { id: 2, name: 'random', type: 'text' as const };
const dragEvent = (files: File[]) => ({ dataTransfer: { types: ['Files'], files, dropEffect: '' } });
const input = () => screen.getByRole('textbox') as HTMLInputElement;
const sendButton = () => screen.getByRole('button', { name: /enviar mensaje/i });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearChatDrafts();
});

describe('Per-channel drafts', () => {
  it('keeps text and staged attachment in channel A while visiting B, and sends them to A', async () => {
    const upload = vi
      .spyOn(api, 'uploadChatFile')
      .mockResolvedValue({ url: '/api/files/aaaa1111', name: 'a.zip', size: 1, folder: 'general' });
    const onSend = vi.fn().mockResolvedValue(undefined);
    const props = { messages: [], onlineUsers: [], wsConnected: true, onSendMessage: onSend };
    const { container, rerender } = render(<TextChat channel={general} {...props} />);

    fireEvent.drop(container.querySelector('.chat-layout')!, dragEvent([new File(['a'], 'a.zip')]));
    expect(await screen.findByText('a.zip')).toBeInTheDocument();
    fireEvent.change(input(), { target: { value: 'para general' } });

    rerender(<TextChat channel={random} {...props} />);
    expect(input().value).toBe('');
    expect(screen.queryByText('a.zip')).not.toBeInTheDocument();
    fireEvent.change(input(), { target: { value: 'borrador de random' } });

    rerender(<TextChat channel={general} {...props} />);
    expect(input().value).toBe('para general');
    expect(screen.getByText('a.zip')).toBeInTheDocument();

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(upload).toHaveBeenCalledWith(expect.any(File), { channelId: 1 });
    expect(onSend).toHaveBeenCalledWith(1, 'para general', '/api/files/aaaa1111', undefined, expect.any(String));
    await waitFor(() => expect(screen.queryByText('a.zip')).not.toBeInTheDocument());
    expect(input().value).toBe('');

    // B's own draft was kept too, also across an unmount (switching to voice and back).
    rerender(<TextChat channel={random} {...props} />);
    expect(input().value).toBe('borrador de random');
  });

  it('survives the chat being unmounted (e.g. a trip to the voice view)', () => {
    const props = { messages: [], onlineUsers: [], wsConnected: true, onSendMessage: vi.fn() };
    const { unmount } = render(<TextChat channel={general} {...props} />);
    fireEvent.change(input(), { target: { value: 'a medias' } });
    unmount();
    render(<TextChat channel={general} {...props} />);
    expect(input().value).toBe('a medias');
  });
});

describe('Confirmed sends', () => {
  it('keeps the uploaded file staged when the send is not confirmed and retries without re-uploading', async () => {
    const upload = vi
      .spyOn(api, 'uploadChatFile')
      .mockResolvedValue({ url: '/api/files/bbbb2222', name: 'b.zip', size: 1, folder: 'general' });
    const onSend = vi
      .fn()
      .mockRejectedValueOnce(new Error('Se perdió la conexión antes de que el servidor confirmara el envío.'))
      .mockResolvedValueOnce(undefined);
    const { container } = render(
      <TextChat channel={general} messages={[]} onlineUsers={[]} wsConnected onSendMessage={onSend} />,
    );
    fireEvent.drop(container.querySelector('.chat-layout')!, dragEvent([new File(['b'], 'b.zip')]));
    expect(await screen.findByText('b.zip')).toBeInTheDocument();
    fireEvent.change(input(), { target: { value: 'mira' } });

    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(/se perdió la conexión/i);
    expect(screen.getByText('b.zip')).toBeInTheDocument();
    expect(input().value).toBe('mira');

    fireEvent.click(sendButton());
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('b.zip')).not.toBeInTheDocument());
    expect(upload).toHaveBeenCalledTimes(1);
    const [first, second] = onSend.mock.calls;
    expect(second).toEqual(first);
    expect(first![4]).toEqual(expect.any(String));
    expect(input().value).toBe('');
  });

  it('keeps a text message in the box until it is confirmed, then clears only what was sent', async () => {
    let confirm!: () => void;
    const onSend = vi.fn(() => new Promise<void>((resolve) => (confirm = resolve)));
    render(<TextChat channel={general} messages={[]} onlineUsers={[]} wsConnected onSendMessage={onSend} />);
    fireEvent.change(input(), { target: { value: 'hola' } });
    fireEvent.submit(input().closest('form')!);
    expect(input().value).toBe('hola');
    fireEvent.change(input(), { target: { value: 'hola y otra' } });
    await act(async () => confirm());
    expect(input().value).toBe('y otra');
  });
});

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

const message = (over: Partial<ChatMessage>): ChatMessage => ({
  id: 1,
  channelId: 1,
  userId: 1,
  username: 'alex',
  content: 'hola',
  createdAt: 1000,
  ...over,
});

async function setupStore(history: ChatMessage[] = []) {
  MockWebSocket.sockets = [];
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
  vi.spyOn(api, 'listChannels').mockResolvedValue([general]);
  const getMessages = vi.spyOn(api, 'getChannelMessages').mockResolvedValue(history);
  vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
  const hook = renderHook(() => useRoomStore());
  await waitFor(() => expect(hook.result.current.wsStatus).toBe('connected'));
  await waitFor(() => expect(getMessages).toHaveBeenCalled());
  return { ...hook, getMessages, socket: () => MockWebSocket.sockets[MockWebSocket.sockets.length - 1]! };
}

describe('useRoomStore chat delivery', () => {
  it('a send cut by a disconnect fails, and the retry with the same clientId ends in one message', async () => {
    const { result, socket } = await setupStore();
    const first = socket();
    let outcome: unknown = 'pending';
    act(() => {
      result.current.sendChatMessage(1, 'foto', '/api/uploads/abcdef12', undefined, 'retry-0001').then(
        () => (outcome = 'ok'),
        (err: Error) => (outcome = err.message),
      );
    });
    expect(first.sent()).toEqual([
      { type: 'chat:send', channelId: 1, content: 'foto', attachmentUrl: '/api/uploads/abcdef12', clientId: 'retry-0001' },
    ]);
    // The server stored it, but the connection dropped before its broadcast reached us.
    first.drop();
    await waitFor(() => expect(outcome).toMatch(/se perdió la conexión/i));
    expect(result.current.wsStatus).toBe('disconnected');

    await waitFor(() => expect(MockWebSocket.sockets).toHaveLength(2), { timeout: 3000 });
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    const second = socket();
    let retried = false;
    act(() => {
      void result.current
        .sendChatMessage(1, 'foto', '/api/uploads/abcdef12', undefined, 'retry-0001')
        .then(() => (retried = true));
    });
    expect(second.sent().at(-1)).toMatchObject({ type: 'chat:send', clientId: 'retry-0001' });
    second.emit({ type: 'chat:ack', clientId: 'retry-0001', messageId: 7, channelId: 1 });
    await waitFor(() => expect(retried).toBe(true));
  });

  it('resolves on its own broadcast and rejects on a server error for that clientId', async () => {
    const { result, socket } = await setupStore();
    let ok = false;
    let failed = '';
    act(() => {
      void result.current.sendChatMessage(1, 'hola', undefined, undefined, 'ok-000001').then(() => (ok = true));
      result.current
        .sendChatMessage(1, 'x', undefined, 99, 'bad-000001')
        .catch((err: Error) => (failed = err.message));
    });
    socket().emit({ type: 'chat:message', message: message({ id: 5, content: 'hola' }), clientId: 'ok-000001' });
    socket().emit({ type: 'error', code: 'INVALID_MESSAGE', requestType: 'chat:send', message: 'Ese mensaje ya no existe', clientId: 'bad-000001' });
    await waitFor(() => expect(ok).toBe(true));
    await waitFor(() => expect(failed).toBe('Ese mensaje ya no existe'));
    expect(result.current.appError).toBeNull();
    expect(result.current.messagesByChannel[1]).toHaveLength(1);
  });

  it('rejects immediately while offline instead of losing the message', async () => {
    const { result, socket } = await setupStore();
    socket().readyState = 3;
    await expect(result.current.sendChatMessage(1, 'hola')).rejects.toThrow(/sin conexión/i);
    expect(socket().send).not.toHaveBeenCalled();
  });

  it('re-reads the channel on screen after a reconnect and reconciles it by id', async () => {
    const { result, socket, getMessages } = await setupStore([message({ id: 1 }), message({ id: 2, content: 'luego borrado' })]);
    await waitFor(() => expect(result.current.messagesByChannel[1]).toHaveLength(2));
    getMessages.mockResolvedValue([
      message({ id: 1, content: 'hola (editado)', editedAt: 2000 }),
      message({ id: 3, content: 'escrito durante el corte' }),
    ]);
    socket().drop();
    await waitFor(() => expect(MockWebSocket.sockets).toHaveLength(2), { timeout: 3000 });
    await waitFor(() =>
      expect(result.current.messagesByChannel[1]?.map((m) => [m.id, m.content])).toEqual([
        [1, 'hola (editado)'],
        [3, 'escrito durante el corte'],
      ]),
    );
  });

  it('mergeHistory keeps older cached and newer live messages around the fetched page', () => {
    const cached = [message({ id: 1 }), message({ id: 5 }), message({ id: 6 }), message({ id: 9 })];
    const fresh = [message({ id: 5, content: 'nuevo' }), message({ id: 7 })];
    expect(mergeHistory(cached, fresh).map((m) => m.id)).toEqual([1, 5, 7, 9]);
    expect(mergeHistory(cached, [])).toEqual([]);
  });
});

describe('Logout', () => {
  it('stays signed in with an error when the server did not confirm, and logs out on retry', async () => {
    const { result } = await setupStore();
    const logout = vi.spyOn(api, 'logout').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await act(async () => result.current.logout());
    expect(result.current.user).not.toBeNull();
    expect(result.current.logoutError).toMatch(/no se pudo cerrar la sesión/i);

    logout.mockResolvedValueOnce(undefined);
    await act(async () => result.current.logout());
    expect(result.current.user).toBeNull();
    expect(result.current.logoutError).toBeNull();
  });

  it('shows a Spanish rate-limit message when login answers 429', async () => {
    vi.spyOn(api, 'me').mockRejectedValue(new ApiError('Unauthorized', 401));
    vi.spyOn(api, 'login').mockRejectedValue(new ApiError('Too many failed attempts, try again later', 429));
    const { result } = renderHook(() => useRoomStore());
    await act(async () => {
      await result.current.login('alex', 'mal').catch(() => undefined);
    });
    expect(result.current.authError).toMatch(/demasiados intentos/i);
  });

  it('treats a 401 (session already gone) as logged out', async () => {
    const { result } = await setupStore();
    vi.spyOn(api, 'logout').mockRejectedValue(new ApiError('Unauthorized', 401));
    await act(async () => result.current.logout());
    expect(result.current.user).toBeNull();
  });

  it('goes back to login when the server closes the socket because the session was revoked', async () => {
    const { result, socket } = await setupStore();
    socket().drop(4001, 'Session revoked');
    expect(result.current.user).toBeNull();
    expect(result.current.wsStatus).toBe('unauthorized');
    expect(result.current.authError).toMatch(/tu sesión se cerró/i);
    expect(MockWebSocket.sockets).toHaveLength(1);
  });

  it('drops every saved draft when the session ends', async () => {
    const { result, socket } = await setupStore();
    const props = { messages: [], onlineUsers: [], wsConnected: true, onSendMessage: vi.fn() };
    const { unmount } = render(<TextChat channel={general} {...props} />);
    fireEvent.change(input(), { target: { value: 'secreto' } });
    unmount();
    socket().drop(4001, 'Unauthorized');
    expect(result.current.user).toBeNull();
    render(<TextChat channel={general} {...props} />);
    expect(input().value).toBe('');
  });
});

describe('useRoomStore profile edits', () => {
  it('editing the profile keeps the same WebSocket and does not reload the session data', async () => {
    const { result } = await setupStore();
    const listChannels = vi.mocked(api.listChannels);
    const channelCalls = listChannels.mock.calls.length;
    vi.spyOn(api, 'updateProfile').mockResolvedValue({ id: 1, username: 'alex2', role: 'member' });
    await act(async () => {
      await result.current.updateProfile({ displayName: 'alex2' });
    });
    expect(result.current.user?.username).toBe('alex2');
    expect(MockWebSocket.sockets).toHaveLength(1);
    expect(MockWebSocket.sockets[0]!.close).not.toHaveBeenCalled();
    expect(listChannels.mock.calls.length).toBe(channelCalls);
  });
});

describe('useRoomStore user:updated', () => {
  it('leaves the history untouched when nobody on it changed, and only replaces the renamed messages', async () => {
    const history = [message({ id: 1, userId: 1 }), message({ id: 2, userId: 2, username: 'bea' })];
    const { result, socket } = await setupStore(history);
    await waitFor(() => expect(result.current.messagesByChannel[1]).toHaveLength(2));
    const before = result.current.messagesByChannel;

    socket().emit({ type: 'user:updated', user: { id: 99, username: 'nadie', avatarUrl: null } });
    expect(result.current.messagesByChannel).toBe(before);

    socket().emit({ type: 'user:updated', user: { id: 2, username: 'Bea', avatarUrl: null } });
    const after = result.current.messagesByChannel[1]!;
    expect(after[1]!.username).toBe('Bea');
    expect(after[0]).toBe(before[1]![0]);
  });
});

describe('useRoomStore server clock', () => {
  it('a delayed playlist:state does not move the clock offset', async () => {
    const { result, socket } = await setupStore();
    const state = { queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: 0 };
    socket().emit({ type: 'playlist:state', state, serverNowMs: Date.now() + 5000 });
    const first = result.current.serverClockOffsetMs;
    expect(first).toBeGreaterThan(4900);
    // Same server clock, but this frame spent 400 ms more on the way.
    socket().emit({ type: 'playlist:state', state, serverNowMs: Date.now() + 4600 });
    expect(result.current.serverClockOffsetMs).toBe(first);
  });
});
