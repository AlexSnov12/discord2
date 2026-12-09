import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';
import { api } from '../src/api/client.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { ChatMessage } from '../src/types/discord.js';

const channel = { id: 1, name: 'general', type: 'text' as const };
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 1, channelId: 1, userId: 7, username: 'ana', content: 'hola', createdAt: Date.now(), ...over,
});

function setup(messages: ChatMessage[], props: Partial<Parameters<typeof TextChat>[0]> = {}) {
  const handlers = {
    onSendMessage: vi.fn(),
    onDeleteMessage: vi.fn(),
    onEditMessage: vi.fn(),
    onReact: vi.fn(),
    onPinMessage: vi.fn(),
  };
  render(
    <TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected currentUserId={7} {...handlers} {...props} />,
  );
  return handlers;
}

const labels = () => screen.getAllByRole('menuitem').map((i) => i.textContent?.trim());

afterEach(() => vi.restoreAllMocks());

describe('message context menu', () => {
  it('opens with right click, the ⋯ button and long press, and closes on outside click', () => {
    vi.useFakeTimers();
    try {
      setup([msg()]);
      const row = document.querySelector('[data-message-id="1"]')!;
      fireEvent.contextMenu(row, { clientX: 50, clientY: 60 });
      expect(screen.getByRole('menu')).toBeInTheDocument();
      fireEvent.mouseDown(document.body);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
      expect(screen.getByRole('menu')).toBeInTheDocument();
      fireEvent.mouseDown(document.body);

      fireEvent.touchStart(row, { touches: [{ clientX: 10, clientY: 10 }] });
      act(() => void vi.advanceTimersByTime(600));
      expect(screen.getByRole('menu')).toBeInTheDocument();
      fireEvent.mouseDown(document.body);

      fireEvent.touchStart(row, { touches: [{ clientX: 10, clientY: 10 }] });
      fireEvent.touchMove(row);
      act(() => void vi.advanceTimersByTime(600));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is keyboard accessible: focus, arrows, wrap-around and Escape', () => {
    setup([msg()]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toHaveFocus();
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(items[items.length - 1]).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('is repositioned so it never leaves the screen', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 200, height: 300, top: 0, left: 0, right: 200, bottom: 300, x: 0, y: 0, toJSON: () => ({}),
    });
    setup([msg()]);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 });
    fireEvent.contextMenu(document.querySelector('[data-message-id="1"]')!, { clientX: 990, clientY: 690 });
    const menu = screen.getByRole('menu');
    expect(menu.style.left).toBe('792px'); // 1000 - 200 - 8
    expect(menu.style.top).toBe('392px'); // 700 - 300 - 8
  });

  it('only shows allowed actions: no edit/delete/pin on other people\'s messages', () => {
    setup([msg({ userId: 9 })]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    expect(labels()).toEqual(expect.arrayContaining(['Responder']));
    for (const forbidden of ['Editar mensaje', 'Eliminar mensaje', 'Fijar mensaje']) {
      expect(labels()).not.toContain(forbidden);
    }
  });

  it('lets an admin pin and delete others\' messages but not edit them', () => {
    setup([msg({ userId: 9 })], { isAdmin: true });
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    expect(labels()).toEqual(expect.arrayContaining(['Fijar mensaje', 'Eliminar mensaje']));
    expect(labels()).not.toContain('Editar mensaje');
  });

  it('hides edit and copy for attachment-only messages (images, files, stickers)', () => {
    setup([msg({ content: '', attachmentUrl: '/api/stickers/abcdef12/image' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    expect(labels()).not.toContain('Editar mensaje');
    expect(labels()).not.toContain('Copiar texto');
    expect(labels()).toContain('Eliminar mensaje'); // still works on own messages
  });

  it('hides edit for text with an attachment but allows copying the text', () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
    setup([msg({ content: 'pie de foto', attachmentUrl: '/api/uploads/abcdef12' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    expect(labels()).not.toContain('Editar mensaje');
    expect(labels()).toContain('Copiar texto');
  });
});

describe('menu actions', () => {
  it('copies the text and hides the option when the clipboard is unavailable', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    setup([msg({ content: 'copiame' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /copiar texto/i }));
    expect(writeText).toHaveBeenCalledWith('copiame');

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    expect(labels()).not.toContain('Copiar texto');
  });

  it('edits in place with Enter, cancels with Escape, and shows "(editado)"', () => {
    const { onEditMessage } = setup([msg({ content: 'viejo', editedAt: 5 })]);
    expect(screen.getByText('(editado)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Editar mensaje' }));
    const input = screen.getByLabelText('Editar mensaje');
    fireEvent.change(input, { target: { value: '  nuevo ' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onEditMessage).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Editar mensaje')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Editar mensaje' }));
    const again = screen.getByLabelText('Editar mensaje');
    fireEvent.change(again, { target: { value: '  nuevo ' } });
    fireEvent.keyDown(again, { key: 'Enter' });
    expect(onEditMessage).toHaveBeenCalledWith(1, 'nuevo');
  });

  it('replies with a quote bar and sends the original id', async () => {
    const { onSendMessage } = setup([msg({ id: 4, userId: 9, username: 'beto', content: 'pregunta' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Responder' }));
    expect(screen.getByText(/respondiendo a/i)).toBeInTheDocument();
    const input = screen.getByPlaceholderText(/enviar mensaje/i);
    fireEvent.change(input, { target: { value: 'respuesta' } });
    fireEvent.submit(input.closest('form')!);
    expect(onSendMessage).toHaveBeenCalledWith(1, 'respuesta', undefined, 4, expect.any(String));
    await waitFor(() => expect(screen.queryByText(/respondiendo a/i)).not.toBeInTheDocument());
  });

  it('shows the quote in a reply, jumps to the original, and says "Mensaje eliminado" if it is gone', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    setup([
      msg({ id: 1, userId: 9, username: 'beto', content: 'original' }),
      msg({ id: 2, content: 'resp', replyToId: 1, reply: { id: 1, userId: 9, username: 'beto', content: 'original', hasAttachment: false } }),
      msg({ id: 3, content: 'huérfana', replyToId: 99, reply: null }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Ir al mensaje de beto' }));
    expect(scroll).toHaveBeenCalled();
    expect(screen.getByText('Mensaje eliminado')).toBeInTheDocument();
  });

  it('pins and unpins, and lists pinned messages in a panel that jumps to them', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { onPinMessage } = setup(
      [msg({ id: 1, content: 'normal' }), msg({ id: 2, content: 'fijado', pinnedAt: 10 })],
      { pins: [msg({ id: 2, content: 'fijado', pinnedAt: 10 })] },
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Más acciones' })[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Fijar mensaje' }));
    expect(onPinMessage).toHaveBeenCalledWith(1, true);
    fireEvent.click(screen.getAllByRole('button', { name: 'Más acciones' })[1]!);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Desfijar mensaje' }));
    expect(onPinMessage).toHaveBeenCalledWith(2, false);

    fireEvent.click(screen.getByRole('button', { name: 'Mensajes fijados' }));
    const panel = screen.getByRole('region', { name: /mensajes fijados/i });
    fireEvent.click(within(panel).getByRole('button', { name: /ana\s*fijado/i }));
    expect(scroll).toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: /mensajes fijados/i })).not.toBeInTheDocument();
  });
});

describe('reactions', () => {
  it('reacts from the quick row and the full emoji picker', () => {
    const { onReact } = setup([msg()]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reaccionar con 👍' }));
    expect(onReact).toHaveBeenCalledWith(1, { emoji: '👍' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Más emojis' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reaccionar con 🔥' }));
    expect(onReact).toHaveBeenLastCalledWith(1, { emoji: '🔥' });
  });

  it('offers the sticker picker for reactions', async () => {
    vi.spyOn(api, 'listStickers').mockResolvedValue([]);
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    setup([msg()]);
    fireEvent.click(screen.getByRole('button', { name: 'Más acciones' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /reaccionar con sticker/i }));
    expect(document.querySelector('.msg-menu-sticker .sticker-picker')).not.toBeNull();
  });

  it('renders chips with count and tooltip, and toggles on click', () => {
    const { onReact } = setup([
      msg({
        reactions: [
          { key: '👍', emoji: '👍', users: [{ id: 7, username: 'ana' }, { id: 9, username: 'beto' }] },
          { key: 'sticker:abcdef12', stickerId: 'abcdef12', users: [{ id: 9, username: 'beto' }] },
        ],
      }),
    ]);
    const chip = screen.getByRole('button', { name: /ana y beto reaccionaron con 👍/ });
    expect(chip).toHaveAttribute('title', 'ana y beto reaccionaron con 👍');
    expect(chip).toHaveAttribute('aria-pressed', 'true'); // mine
    expect(within(chip).getByText('2')).toBeInTheDocument();
    fireEvent.click(chip);
    expect(onReact).toHaveBeenCalledWith(1, { emoji: '👍' });

    const stickerChip = screen.getByRole('button', { name: /con un sticker/ });
    expect(stickerChip).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(stickerChip);
    expect(onReact).toHaveBeenCalledWith(1, { stickerId: 'abcdef12' });
    fireEvent.error(within(stickerChip).getByAltText('Sticker')); // deleted sticker: chip disappears
    expect(screen.queryByRole('button', { name: /con un sticker/ })).not.toBeInTheDocument();
  });
});

describe('useRoomStore chat events', () => {
  it('applies chat:edited, chat:reactions and chat:pinned, and sends the new commands', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([
      { id: 10, channelId: 1, userId: 1, username: 'alex', content: 'a', createdAt: 1 },
    ]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    const sockets: MockWebSocket[] = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
    }
    vi.stubGlobal('WebSocket', MockWebSocket);
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    await waitFor(() => expect(result.current.messagesByChannel[1]).toHaveLength(1));
    const emit = (data: unknown) => act(() => void sockets[0]!.onmessage?.({ data: JSON.stringify(data) }));

    act(() => {
      result.current.editChatMessage(10, 'x');
      result.current.reactToMessage(10, { emoji: '👍' });
      result.current.pinChatMessage(10, true);
      void result.current.sendChatMessage(1, 'r', undefined, 10, 'client-id-1');
    });
    const sent = sockets[0]!.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent).toEqual([
      { type: 'chat:edit', messageId: 10, content: 'x' },
      { type: 'chat:react', messageId: 10, emoji: '👍' },
      { type: 'chat:pin', messageId: 10, pinned: true },
      { type: 'chat:send', channelId: 1, content: 'r', replyTo: 10, clientId: 'client-id-1' },
    ]);

    emit({ type: 'chat:edited', channelId: 1, messageId: 10, content: 'editado', editedAt: 99 });
    expect(result.current.messagesByChannel[1]![0]).toMatchObject({ content: 'editado', editedAt: 99 });

    emit({ type: 'chat:reactions', channelId: 1, messageId: 10, reactions: [{ key: '👍', emoji: '👍', users: [{ id: 1, username: 'alex' }] }] });
    expect(result.current.messagesByChannel[1]![0]!.reactions).toHaveLength(1);

    emit({ type: 'chat:pinned', channelId: 1, messageId: 10, pinned: true, message: { id: 10, channelId: 1, userId: 1, username: 'alex', content: 'editado', createdAt: 1, pinnedAt: 55 } });
    expect(result.current.pinsByChannel[1]!.map((m) => m.id)).toEqual([10]);
    expect(result.current.messagesByChannel[1]![0]!.pinnedAt).toBe(55);

    emit({ type: 'chat:message', message: { id: 11, channelId: 1, userId: 1, username: 'alex', content: 'resp', createdAt: 2, replyToId: 10, reply: { id: 10, userId: 1, username: 'alex', content: 'editado', hasAttachment: false } } });
    expect(result.current.messagesByChannel[1]![1]!.reply).not.toBeNull();
    emit({ type: 'chat:pinned', channelId: 1, messageId: 10, pinned: false });
    expect(result.current.pinsByChannel[1]).toEqual([]);
    expect(result.current.messagesByChannel[1]![0]!.pinnedAt).toBeNull();

    emit({ type: 'chat:deleted', channelId: 1, messageId: 10 });
    expect(result.current.messagesByChannel[1]!.map((m) => [m.id, m.reply])).toEqual([[11, null]]);
  });
});
