import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { clearChatDrafts } from '../src/state/chatDrafts.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { NsfwGate } from '../src/components/NsfwGate.js';
import { ChannelSidebar } from '../src/components/ChannelSidebar.js';
import type { Channel, ChatMessage, User } from '../src/types/discord.js';

const WARNING = 'Este canal puede contener contenido para adultos. ¿Seguro que quieres entrar?';
const general: Channel = { id: 1, name: 'general', type: 'text', nsfw: false };
const adultos: Channel = { id: 2, name: 'adultos', type: 'text', nsfw: true };
const sala: Channel = { id: 3, name: 'Sala', type: 'voice', nsfw: false };

const message = (over: Partial<ChatMessage>): ChatMessage => ({
  id: 1,
  channelId: 1,
  userId: 9,
  username: 'beto',
  content: 'hola',
  createdAt: 1000,
  ...over,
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
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearChatDrafts();
});

async function setupStore(accepted: number[] = []) {
  MockWebSocket.sockets = [];
  vi.stubGlobal('WebSocket', MockWebSocket);
  vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
  vi.spyOn(api, 'listChannels').mockResolvedValue([general, adultos, sala]);
  vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
  const getAcks = vi.spyOn(api, 'getNsfwAcks').mockResolvedValue(accepted);
  const accept = vi.spyOn(api, 'acceptNsfwChannel').mockResolvedValue(undefined);
  const getMessages = vi
    .spyOn(api, 'getChannelMessages')
    .mockImplementation(async (channelId: number) => [message({ id: 10 + channelId, channelId, content: `en ${channelId}` })]);
  const getPins = vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
  const hook = renderHook(() => useRoomStore());
  await waitFor(() => expect(hook.result.current.wsStatus).toBe('connected'));
  await waitFor(() => expect(hook.result.current.nsfwAcksLoaded).toBe(true));
  await waitFor(() => expect(getMessages).toHaveBeenCalledWith(1));
  const socket = () => MockWebSocket.sockets[MockWebSocket.sockets.length - 1]!;
  const calledFor = (spy: { mock: { calls: unknown[][] } }, id: number) => spy.mock.calls.some((c) => c[0] === id);
  return { ...hook, getAcks, accept, getMessages, getPins, socket, calledFor };
}

describe('NSFW warning (NsfwGate)', () => {
  it('shows the warning with «Entrar» and «Volver», focusing the safe choice', () => {
    const onAccept = vi.fn();
    const onBack = vi.fn();
    render(<NsfwGate channel={adultos} ready onAccept={onAccept} onBack={onBack} />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(WARNING);
    expect(screen.getByRole('button', { name: 'Volver' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Volver' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Entrar' }));
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it('only shows a loading state while it does not know yet whether the user accepted', () => {
    render(<NsfwGate channel={adultos} ready={false} onAccept={vi.fn()} onBack={vi.fn()} />);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Entrar' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});

describe('NSFW channels in the store', () => {
  it('loads nothing of the channel until «Entrar», then remembers it on the server', async () => {
    const { result, getMessages, getPins, accept, calledFor } = await setupStore();
    expect(result.current.activeChannelId).toBe(1);

    act(() => result.current.selectTextChannel(2));
    expect(result.current.activeChannelId).toBe(2);
    expect(result.current.nsfwAccepted.has(2)).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(calledFor(getMessages, 2)).toBe(false);
    expect(calledFor(getPins, 2)).toBe(false);
    expect(result.current.messagesByChannel[2]).toBeUndefined();

    await act(async () => result.current.acceptNsfwChannel(2));
    expect(accept).toHaveBeenCalledWith(2);
    expect(result.current.nsfwAccepted.has(2)).toBe(true);
    await waitFor(() => expect(result.current.messagesByChannel[2]?.[0]?.content).toBe('en 2'));
  });

  it('«Volver» goes back to the previous channel or activity without loading anything', async () => {
    const { result, getMessages, calledFor } = await setupStore();
    act(() => result.current.selectTextChannel(2));
    act(() => result.current.leaveNsfwChannel(2));
    expect(result.current.activeChannelId).toBe(1);
    expect(result.current.activeView).toBe('chat');

    // From the playlist: «Volver» returns to the playlist.
    act(() => result.current.setActiveView('playlist'));
    act(() => result.current.selectTextChannel(2));
    expect(result.current.activeView).toBe('chat');
    act(() => result.current.leaveNsfwChannel(2));
    expect(result.current.activeView).toBe('playlist');
    expect(result.current.activeChannelId).toBe(1);
    expect(calledFor(getMessages, 2)).toBe(false);
  });

  it('does not ask again for a channel accepted before (on any device)', async () => {
    const { result, getAcks, getMessages, calledFor } = await setupStore([2]);
    expect(getAcks).toHaveBeenCalled();
    expect(result.current.nsfwAccepted.has(2)).toBe(true);
    act(() => result.current.selectTextChannel(2));
    await waitFor(() => expect(calledFor(getMessages, 2)).toBe(true));
  });

  it('counts unread hints of a pending NSFW channel without receiving any content', async () => {
    const { result, socket } = await setupStore();
    socket().emit({ type: 'chat:activity', channelId: 2, messageId: 50, userId: 9 });
    socket().emit({ type: 'chat:activity', channelId: 2, messageId: 50, userId: 9 });
    expect(result.current.unreadByChannel[2]).toBe(1);
    expect(result.current.messagesByChannel[2]).toBeUndefined();
  });

  it('a channel just marked NSFW forgets what this client had of it and asks again', async () => {
    const { result, socket } = await setupStore();
    act(() => result.current.selectTextChannel(2));
    await act(async () => result.current.acceptNsfwChannel(2));
    await waitFor(() => expect(result.current.messagesByChannel[2]).toBeDefined());
    // Marked off, then on again by an admin.
    socket().emit({ type: 'channels:updated', channels: [general, { ...adultos, nsfw: false }, sala] });
    socket().emit({ type: 'channels:updated', channels: [general, adultos, sala] });
    expect(result.current.nsfwAccepted.has(2)).toBe(false);
    expect(result.current.messagesByChannel[2]).toBeUndefined();
  });
});

describe('NSFW in the channel list', () => {
  const admin: User = { id: 1, username: 'alex', role: 'admin' };
  const baseProps = {
    user: admin,
    channels: [general, adultos, sala],
    activeChannelId: 1,
    activeVoiceChannelId: null,
    activeView: 'chat' as const,
    wsStatus: 'connected' as const,
    playlistPlaying: false,
    playlistCount: 0,
    onSelectTextChannel: vi.fn(),
    onJoinVoiceChannel: vi.fn(),
    onSelectView: vi.fn(),
    onDeleteChannel: vi.fn().mockResolvedValue(undefined),
    onLogout: vi.fn(),
  };

  it('labels NSFW channels', () => {
    render(<ChannelSidebar {...baseProps} onCreateChannel={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'adultos, canal NSFW' })).toHaveTextContent('NSFW');
    expect(screen.getByRole('button', { name: 'general' })).not.toHaveTextContent('NSFW');
  });

  it('creates a text channel with the «NSFW (contenido para adultos)» switch', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    render(<ChannelSidebar {...baseProps} onCreateChannel={onCreate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Crear canal de texto' }));
    fireEvent.change(screen.getByPlaceholderText('ej. musica'), { target: { value: 'picante' } });
    const toggle = screen.getByRole('switch', { name: 'NSFW (contenido para adultos)' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Crear' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('picante', 'text', true));

    // Voice rooms have no such option.
    fireEvent.click(screen.getByRole('button', { name: 'Crear sala de voz' }));
    expect(screen.queryByRole('switch', { name: /NSFW/ })).not.toBeInTheDocument();
  });

  it('lets an admin mark or unmark an existing channel; members do not see the control', () => {
    const onSet = vi.fn();
    const { rerender } = render(<ChannelSidebar {...baseProps} onCreateChannel={vi.fn()} onSetChannelNsfw={onSet} />);
    fireEvent.click(screen.getByRole('button', { name: 'Marcar general como NSFW' }));
    expect(onSet).toHaveBeenCalledWith(1, true);
    fireEvent.click(screen.getByRole('button', { name: 'Quitar la marca NSFW de adultos' }));
    expect(onSet).toHaveBeenCalledWith(2, false);

    rerender(
      <ChannelSidebar {...baseProps} user={{ ...admin, role: 'member' }} onCreateChannel={vi.fn()} onSetChannelNsfw={onSet} />,
    );
    expect(screen.queryByRole('button', { name: /como NSFW/ })).not.toBeInTheDocument();
  });
});

describe('NSFW channel in the app', () => {
  it('shows the warning instead of the chat, and the messages only after «Entrar»', async () => {
    const { default: App } = await import('../src/App.js');
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([general, adultos, sala]);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    vi.spyOn(api, 'getNsfwAcks').mockResolvedValue([]);
    const accept = vi.spyOn(api, 'acceptNsfwChannel').mockResolvedValue(undefined);
    const getMessages = vi
      .spyOn(api, 'getChannelMessages')
      .mockImplementation(async (channelId: number) => [
        message({ id: 10 + channelId, channelId, content: channelId === 2 ? 'contenido picante' : 'hola general' }),
      ]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);

    render(<App />);
    expect(await screen.findByText('hola general')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'adultos, canal NSFW' }));
    expect(await screen.findByText(WARNING)).toBeInTheDocument();
    expect(screen.queryByText('contenido picante')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /mensaje/i })).not.toBeInTheDocument();
    expect(getMessages.mock.calls.some((c) => c[0] === 2)).toBe(false);

    // «Volver» → back in #general.
    fireEvent.click(screen.getByRole('button', { name: 'Volver' }));
    expect(await screen.findByText('hola general')).toBeInTheDocument();
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();

    // Again, and «Entrar» this time.
    fireEvent.click(screen.getByRole('button', { name: 'adultos, canal NSFW' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Entrar' }));
    expect(await screen.findByText('contenido picante')).toBeInTheDocument();
    expect(accept).toHaveBeenCalledWith(2);

    // Leaving and coming back does not ask again.
    fireEvent.click(screen.getByRole('button', { name: 'general' }));
    fireEvent.click(screen.getByRole('button', { name: 'adultos, canal NSFW' }));
    expect(await screen.findByText('contenido picante')).toBeInTheDocument();
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });
});
