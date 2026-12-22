import type { ComponentProps } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';
import { api } from '../src/api/client.js';
import { clearChatDrafts } from '../src/state/chatDrafts.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { ACTIVE_HISTORY_LIMIT, CACHED_CHANNEL_LIMIT, INACTIVE_HISTORY_LIMIT } from '../src/state/chatHistoryCache.js';
import { mentionsUser, renderChatText } from '../src/utils/chatMarkdown.js';
import * as markdown from '../src/utils/chatMarkdown.js';
import type { ChatMessage } from '../src/types/discord.js';

const channel = { id: 1, name: 'general', type: 'text' as const };
const T0 = new Date(2026, 11, 10, 12, 0).getTime();
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 1,
  channelId: 1,
  userId: 9,
  username: 'beto',
  content: 'hola',
  createdAt: T0,
  ...over,
});

/** jsdom has no layout: fake a 1000px list in a 300px viewport, with a working scrollTop. */
function fakeScrollGeometry() {
  const tops = new WeakMap<Element, number>();
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('message-feed') ? 1000 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('message-feed') ? 300 : 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return tops.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
    tops.set(this, Math.max(0, Math.min(v, 700)));
  });
  return { feed: () => document.querySelector('.message-feed') as HTMLElement };
}

function renderChat(messages: ChatMessage[], props: Partial<ComponentProps<typeof TextChat>> = {}) {
  const handlers = { onSendMessage: vi.fn().mockResolvedValue(undefined), onEditMessage: vi.fn(), onMarkRead: vi.fn() };
  const utils = render(
    <TextChat
      channel={channel}
      messages={messages}
      onlineUsers={[{ userId: 9, username: 'beto' }, { userId: 10, username: 'carla' }]}
      wsConnected
      currentUserId={7}
      currentUser={{ id: 7, username: 'ana', role: 'member' }}
      {...handlers}
      {...props}
    />,
  );
  return { ...utils, ...handlers };
}

beforeEach(() => {
  clearChatDrafts();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearChatDrafts();
});

describe('chat render performance', () => {
  it('does not parse unchanged message rows again while typing in the composer', () => {
    const parse = vi.spyOn(markdown, 'renderChatText');
    renderChat([msg({ id: 1 }), msg({ id: 2, content: '**otro**' })]);
    const calls = parse.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    fireEvent.change(screen.getByRole('textbox', { name: /mensaje para/i }), { target: { value: 'hola' } });
    expect(parse).toHaveBeenCalledTimes(calls);
  });

  it('protects older pages while scrolling, and releases them when returning to the end', () => {
    const { feed } = fakeScrollGeometry();
    const onHistoryFollowingLatest = vi.fn();
    renderChat([msg({ id: 1 }), msg({ id: 2 })], { onHistoryFollowingLatest });
    expect(onHistoryFollowingLatest).toHaveBeenLastCalledWith(1, true);
    feed().scrollTop = 350;
    fireEvent.scroll(feed());
    expect(onHistoryFollowingLatest).toHaveBeenLastCalledWith(1, false);
    fireEvent.click(screen.getByRole('button', { name: /ir al final/i }));
    expect(onHistoryFollowingLatest).toHaveBeenLastCalledWith(1, true);
  });
});

describe('chat markdown', () => {
  const html = (text: string) => {
    const { container } = render(<div>{renderChatText(text, { mentionable: new Set(['ana', 'beto']), me: 'ana' })}</div>);
    return container.firstElementChild!.innerHTML;
  };

  it('renders bold, italic, underline, strike, code and spoilers without HTML injection', () => {
    expect(html('**negrita** *cursiva* __sub__ ~~tachado~~ `x<b>`')).toBe(
      '<span><strong>negrita</strong> <em>cursiva</em> <u>sub</u> <s>tachado</s> <code class="md-code">x&lt;b&gt;</code></span>',
    );
    expect(html('<img src=x onerror=alert(1)>')).toBe('<span>&lt;img src=x onerror=alert(1)&gt;</span>');
    expect(html('snake_case_name')).toBe('<span>snake_case_name</span>');
    expect(html('||secreto||')).toContain('md-spoiler');
  });

  it('renders code blocks, quotes, links and mentions', () => {
    const out = html('mira:\n```js\nconst a = **1**;\n```\n> citado\nhttps://example.com/a?b=1. @ana @beto @nadie');
    expect(out).toContain('<pre class="md-pre" data-lang="js"><code>const a = **1**;</code></pre>');
    expect(out).toContain('<blockquote class="md-quote">citado</blockquote>');
    expect(out).toContain('<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer" class="md-link">');
    expect(out).toContain('<span class="md-mention me">@ana</span>');
    expect(out).toContain('<span class="md-mention">@beto</span>');
    expect(out).toContain('@nadie');
  });

  it('links bare domains as https and leaves look-alikes as text', () => {
    const links = (text: string) =>
      Array.from(
        render(<div>{renderChatText(text)}</div>).container.querySelectorAll('a.md-link'),
        (a) => [a.textContent, a.getAttribute('href')],
      );
    expect(links('jsnov.com')).toEqual([['jsnov.com', 'https://jsnov.com']]);
    expect(links('mira sub.dominio.es/ruta?x=1.')).toEqual([['sub.dominio.es/ruta?x=1', 'https://sub.dominio.es/ruta?x=1']]);
    expect(links('(www.x.org)')).toEqual([['www.x.org', 'https://www.x.org']]);
    expect(links('www.raro.tld:8080/')).toEqual([['www.raro.tld:8080/', 'https://www.raro.tld:8080/']]);
    expect(links('Ve a **yo.jsnov.com**, ¿vale?')).toEqual([['yo.jsnov.com', 'https://yo.jsnov.com']]);
    expect(links('http://a.com y b.net')).toEqual([
      ['http://a.com', 'http://a.com'],
      ['b.net', 'https://b.net'],
    ]);
    // Not links: versions, files, numbers, e-mails, code, words glued to the domain.
    expect(links('v2.6.16 archivo.txt main.py 3.14 192.168.1.1')).toEqual([]);
    expect(links('ana@ejemplo.com ana.es@x.com')).toEqual([]);
    expect(links('`jsnov.com` y\n```\njsnov.com\n```')).toEqual([]);
    expect(links('foo.comx informe.com.txt /ruta/a.com x-y.com')).toEqual([['x-y.com', 'https://x-y.com']]);
  });

  it('detects mentions of a user outside code', () => {
    expect(mentionsUser('hola @Ana!', 'ana')).toBe(true);
    expect(mentionsUser('hola @anabel', 'ana')).toBe(false);
    expect(mentionsUser('`@ana`', 'ana')).toBe(false);
    expect(mentionsUser('correo@ana', 'ana')).toBe(false);
  });
});

describe('opening a channel at the last read message', () => {
  const history = [1, 2, 3, 4, 5].map((id) => msg({ id, content: `m${id}`, createdAt: T0 + id * 10 * 60_000 }));

  it('draws "Nuevos mensajes" above the first unread message and offers to jump to the bottom', () => {
    const { feed } = fakeScrollGeometry();
    renderChat(history, { lastReadId: 3 });
    const divider = screen.getByRole('separator', { name: 'Nuevos mensajes' });
    expect(divider.nextElementSibling).toHaveAttribute('data-message-id', '4');
    // Positioned near the divider, not at the bottom: the button shows the 2 unseen messages.
    expect(feed().scrollTop).toBeLessThan(700);
    const jump = screen.getByRole('button', { name: 'Ir al final, 2 mensajes nuevos' });
    fireEvent.click(jump);
    expect(feed().scrollTop).toBe(700);
    expect(screen.queryByRole('button', { name: /ir al final/i })).not.toBeInTheDocument();
  });

  it('opens at the bottom without a divider when everything was read, and marks new messages read', () => {
    vi.useFakeTimers();
    const { feed } = fakeScrollGeometry();
    const { onMarkRead, rerender } = renderChat(history, { lastReadId: 5 });
    expect(screen.queryByRole('separator', { name: 'Nuevos mensajes' })).not.toBeInTheDocument();
    expect(feed().scrollTop).toBe(700);
    rerender(
      <TextChat
        channel={channel}
        messages={[...history, msg({ id: 6, createdAt: T0 + 61 * 60_000 })]}
        onlineUsers={[]}
        wsConnected
        currentUserId={7}
        onSendMessage={vi.fn()}
        onMarkRead={onMarkRead}
        lastReadId={5}
      />,
    );
    act(() => vi.advanceTimersByTime(1000));
    expect(onMarkRead).toHaveBeenCalledWith(6);
  });

  it('reopens exactly at the bottom a channel left at the bottom, and marks it read on leaving', () => {
    const { feed } = fakeScrollGeometry();
    const other = { id: 2, name: 'random', type: 'text' as const };
    const otherMsgs = [msg({ id: 50, channelId: 2, content: 'otro canal' })];
    const { onMarkRead, rerender } = renderChat(history, { lastReadId: 3 });
    const props = { onlineUsers: [], wsConnected: true, currentUserId: 7, onSendMessage: vi.fn(), onMarkRead };
    // Read down to the bottom and leave before the "mark as read" pause ends.
    fireEvent.click(screen.getByRole('button', { name: 'Ir al final, 2 mensajes nuevos' }));
    expect(onMarkRead).not.toHaveBeenCalled();
    rerender(<TextChat {...props} channel={other} messages={otherMsgs} lastReadId={50} />);
    expect(onMarkRead).toHaveBeenCalledWith(5);
    // Back (the read marker may still be behind): no divider, right at the bottom.
    rerender(<TextChat {...props} channel={channel} messages={history} lastReadId={3} />);
    expect(screen.queryByRole('separator', { name: 'Nuevos mensajes' })).not.toBeInTheDocument();
    expect(feed().scrollTop).toBe(700);

    // Leaving again and getting new messages meanwhile: they still open under "Nuevos".
    rerender(<TextChat {...props} channel={other} messages={otherMsgs} lastReadId={50} />);
    const more = [...history, msg({ id: 6, createdAt: T0 + 70 * 60_000 })];
    rerender(<TextChat {...props} channel={channel} messages={more} lastReadId={5} />);
    expect(screen.getByRole('separator', { name: 'Nuevos mensajes' }).nextElementSibling).toHaveAttribute('data-message-id', '6');
  });

  it('stays glued to the bottom when content grows after positioning (images, stickers, previews)', () => {
    const observers: Array<() => void> = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const { feed } = fakeScrollGeometry();
    renderChat(history, { lastReadId: 5 });
    expect(feed().scrollTop).toBe(700);
    // A sticker below finished loading: the list grew 40px under the view.
    feed().scrollTop = 660;
    act(() => observers.forEach((cb) => cb()));
    expect(feed().scrollTop).toBe(700);
    // Scrolled up on purpose: growth no longer pulls the view down.
    feed().scrollTop = 200;
    fireEvent.scroll(feed());
    act(() => observers.forEach((cb) => cb()));
    expect(feed().scrollTop).toBe(200);
  });

  it('waits for the read state and the history before positioning', () => {
    fakeScrollGeometry();
    const { rerender } = renderChat([], { historyLoaded: false, waitForReadState: true });
    rerender(
      <TextChat channel={channel} messages={history} onlineUsers={[]} wsConnected currentUserId={7} onSendMessage={vi.fn()} lastReadId={2} />,
    );
    expect(screen.getByRole('separator', { name: 'Nuevos mensajes' }).nextElementSibling).toHaveAttribute('data-message-id', '3');
  });

  it('counts new messages that arrive while scrolled up instead of jumping down', () => {
    const { feed } = fakeScrollGeometry();
    const props = { channel, onlineUsers: [], wsConnected: true, currentUserId: 7, onSendMessage: vi.fn(), lastReadId: 5 };
    const { rerender } = render(<TextChat {...props} messages={history} />);
    feed().scrollTop = 100;
    fireEvent.scroll(feed());
    rerender(<TextChat {...props} messages={[...history, msg({ id: 6, createdAt: T0 + 70 * 60_000 })]} />);
    expect(feed().scrollTop).toBe(100);
    expect(screen.getByRole('button', { name: 'Ir al final, 1 mensajes nuevos' })).toBeInTheDocument();
    // Own messages always bring the view down.
    rerender(
      <TextChat {...props} messages={[...history, msg({ id: 6 }), msg({ id: 7, userId: 7, username: 'ana', createdAt: T0 + 80 * 60_000 })]} />,
    );
    expect(feed().scrollTop).toBe(700);
  });

  it('loads older history to reach a quoted message that is not loaded', async () => {
    fakeScrollGeometry();
    const older = [msg({ id: 1, content: 'el original', createdAt: T0 - 3600_000 })];
    const reply = msg({
      id: 60,
      replyToId: 1,
      reply: { id: 1, userId: 9, username: 'beto', content: 'el original', hasAttachment: false },
    });
    let messages = [reply];
    const onLoadOlder = vi.fn(async () => {
      messages = [...older, reply];
      rerender(
        <TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected onSendMessage={vi.fn()} hasMoreHistory={false} onLoadOlder={onLoadOlder} />,
      );
      return older;
    });
    const { rerender } = render(
      <TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected onSendMessage={vi.fn()} hasMoreHistory onLoadOlder={onLoadOlder} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Ir al mensaje de beto' }));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalled());
    await waitFor(() => expect(document.querySelector('[data-message-id="1"]')).toHaveClass('message-flash'));
  });
});

describe('message list layout', () => {
  it('groups consecutive messages of one author and separates days', () => {
    renderChat([
      msg({ id: 1, content: 'uno', createdAt: T0 - 24 * 3600_000 }),
      msg({ id: 2, content: 'dos', createdAt: T0 }),
      msg({ id: 3, content: 'tres', createdAt: T0 + 60_000 }),
      msg({ id: 4, content: 'otro', userId: 10, username: 'carla', createdAt: T0 + 120_000 }),
    ]);
    const row = (id: number) => document.querySelector(`[data-message-id="${id}"]`)!;
    expect(row(2)).not.toHaveClass('compact');
    expect(row(3)).toHaveClass('compact');
    expect(row(4)).not.toHaveClass('compact');
    expect(screen.getAllByRole('separator').map((s) => s.getAttribute('aria-label'))).toHaveLength(2);
    // Every message keeps its actions menu.
    expect(screen.getAllByRole('button', { name: 'Más acciones' })).toHaveLength(4);
  });

  it('highlights messages that mention the signed-in user', () => {
    renderChat([msg({ id: 1, content: 'oye @ana mira' }), msg({ id: 2, content: 'nada' })]);
    expect(document.querySelector('[data-message-id="1"]')).toHaveClass('mentions-me');
    expect(document.querySelector('[data-message-id="2"]')).not.toHaveClass('mentions-me');
  });

  it('shows who is typing', () => {
    renderChat([], { typingUsers: [{ userId: 9, username: 'beto' }, { userId: 10, username: 'carla' }] });
    expect(screen.getByText('beto y carla están escribiendo…')).toBeInTheDocument();
  });
});

describe('composer', () => {
  const box = () => screen.getByRole('textbox', { name: /mensaje para/i }) as HTMLTextAreaElement;

  it('sends with Enter, adds a line with Shift+Enter and pings "typing"', async () => {
    const onTyping = vi.fn();
    const { onSendMessage } = renderChat([], { onTyping });
    fireEvent.change(box(), { target: { value: 'línea 1' } });
    expect(onTyping).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true });
    expect(onSendMessage).not.toHaveBeenCalled();
    fireEvent.change(box(), { target: { value: 'línea 1\nlínea 2' } });
    expect(onTyping).toHaveBeenCalledTimes(1); // throttled
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledWith(1, 'línea 1\nlínea 2', undefined, undefined, expect.any(String)));
  });

  it('edits the last own message with the up arrow on an empty box', () => {
    const { onEditMessage } = renderChat([
      msg({ id: 1, userId: 7, username: 'ana', content: 'viejo' }),
      msg({ id: 2, userId: 7, username: 'ana', content: 'último' }),
      msg({ id: 3, content: 'de beto' }),
    ]);
    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    const editor = screen.getByLabelText('Editar mensaje') as HTMLTextAreaElement;
    expect(editor.value).toBe('último');
    fireEvent.change(editor, { target: { value: 'corregido' } });
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onEditMessage).toHaveBeenCalledWith(2, 'corregido');
  });

  it('autocompletes @mentions with the keyboard', () => {
    renderChat([]);
    fireEvent.change(box(), { target: { value: 'hola @ca', selectionStart: 8 } });
    const list = screen.getByRole('listbox', { name: 'Mencionar a' });
    expect(list).toHaveTextContent('@carla');
    fireEvent.keyDown(box(), { key: 'Tab' });
    expect(box().value).toBe('hola @carla ');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});

describe('useRoomStore read state and typing', () => {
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

  it('bounds recent history, reloads released pages and preserves unread counts for evicted channels', async () => {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    const channels = Array.from({ length: CACHED_CHANNEL_LIMIT + 1 }, (_, i) => ({ ...channel, id: i + 1, name: `canal-${i + 1}` }));
    vi.spyOn(api, 'listChannels').mockResolvedValue(channels);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelPins').mockImplementation(async (channelId) => [msg({ id: channelId * 1000 + 1, channelId })]);
    const serverMessages = new Map(channels.map(({ id: channelId }) => [channelId,
      Array.from({ length: 400 }, (_, i) => msg({ id: channelId * 1000 + i + 1, channelId }))]));
    const getMessages = vi.spyOn(api, 'getChannelMessages').mockImplementation(async (channelId, before) =>
      (serverMessages.get(channelId) ?? []).filter((m) => before === undefined || m.id < before).slice(-50));
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.historyByChannel[1]?.loaded).toBe(true));

    // Deliberate backscroll can keep the historical view intact, even past the live-tail limit.
    for (let i = 0; i < 7; i += 1) await act(async () => { await result.current.loadOlderMessages(1); });
    await act(async () => { await result.current.loadOlderMessages(1); });
    expect(result.current.messagesByChannel[1]).toHaveLength(400);
    expect(result.current.historyByChannel[1]?.hasMore).toBe(false);
    act(() => result.current.setHistoryFollowingLatest(1, true));
    expect(result.current.messagesByChannel[1]).toHaveLength(ACTIVE_HISTORY_LIMIT);
    expect(result.current.historyByChannel[1]?.hasMore).toBe(true);
    const socket = MockWebSocket.sockets[MockWebSocket.sockets.length - 1]!;
    act(() => result.current.setViewingTextChannel(1));
    const live = msg({ id: 1401, channelId: 1 });
    serverMessages.get(1)!.push(live);
    socket.emit({ type: 'chat:message', message: live });
    expect(result.current.messagesByChannel[1]).toHaveLength(ACTIVE_HISTORY_LIMIT);
    expect(result.current.messagesByChannel[1]!.at(-1)?.id).toBe(1401);
    const oldest = result.current.messagesByChannel[1]![0]!.id;
    await act(async () => { await result.current.loadOlderMessages(1); });
    expect(getMessages).toHaveBeenLastCalledWith(1, oldest);
    expect(result.current.messagesByChannel[1]![0]!.id).toBe(oldest - 50);

    act(() => result.current.selectTextChannel(2));
    await waitFor(() => expect(result.current.historyByChannel[2]?.loaded).toBe(true));
    act(() => result.current.setViewingTextChannel(2));
    expect(result.current.messagesByChannel[1]).toHaveLength(INACTIVE_HISTORY_LIMIT);
    const incoming = msg({ id: 1402, channelId: 1 });
    serverMessages.get(1)!.push(incoming);
    socket.emit({ type: 'chat:message', message: incoming });
    expect(result.current.messagesByChannel[1]).toHaveLength(INACTIVE_HISTORY_LIMIT);
    expect(result.current.messagesByChannel[1]!.at(-1)?.id).toBe(1402);
    for (let id = 3; id <= CACHED_CHANNEL_LIMIT + 1; id += 1) {
      act(() => result.current.selectTextChannel(id));
      await waitFor(() => expect(result.current.historyByChannel[id]?.loaded).toBe(true));
    }
    expect(Object.keys(result.current.messagesByChannel)).toHaveLength(CACHED_CHANNEL_LIMIT);
    expect(result.current.messagesByChannel[1]).toBeUndefined();
    expect(result.current.historyByChannel[1]).toBeUndefined();
    expect(result.current.pinsByChannel[1]).toBeUndefined();
    const second = msg({ id: 1403, channelId: 1 });
    serverMessages.get(1)!.push(second);
    socket.emit({ type: 'chat:message', message: second });
    expect(result.current.messagesByChannel[1]).toBeUndefined();
    expect(result.current.unreadByChannel[1]).toBe(2);
    act(() => result.current.selectTextChannel(1));
    await waitFor(() => expect(result.current.historyByChannel[1]?.loaded).toBe(true));
    expect(getMessages).toHaveBeenLastCalledWith(1);
    expect(result.current.messagesByChannel[1]).toHaveLength(50);
    expect(result.current.messagesByChannel[1]!.at(-1)?.id).toBe(1403);
    expect(Object.keys(result.current.messagesByChannel)).toHaveLength(CACHED_CHANNEL_LIMIT);
  });

  it('seeds unread counts from the server, pages history, marks read and tracks typing', async () => {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([channel, { id: 2, name: 'random', type: 'text' }]);
    const page = Array.from({ length: 50 }, (_, i) => msg({ id: 100 + i }));
    const getMessages = vi
      .spyOn(api, 'getChannelMessages')
      .mockImplementation(async (_id, before) => (before ? [msg({ id: 40 })] : page));
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([
      { channelId: 1, lastReadId: 120, unread: 29 },
      { channelId: 2, lastReadId: 7, unread: 3 },
    ]);
    const mark = vi.spyOn(api, 'markChannelRead').mockResolvedValue(149);
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    await waitFor(() => expect(result.current.readStatesLoaded).toBe(true));
    expect(result.current.unreadByChannel).toEqual({ 1: 29, 2: 3 });
    expect(result.current.lastReadByChannel).toEqual({ 1: 120, 2: 7 });
    await waitFor(() => expect(result.current.historyByChannel[1]).toEqual({ loaded: true, hasMore: true }));

    let older: ChatMessage[] = [];
    await act(async () => {
      older = await result.current.loadOlderMessages(1);
    });
    expect(getMessages).toHaveBeenLastCalledWith(1, 100);
    expect(older.map((m) => m.id)).toEqual([40]);
    expect(result.current.messagesByChannel[1]![0]!.id).toBe(40);
    expect(result.current.historyByChannel[1]).toEqual({ loaded: true, hasMore: false });

    act(() => result.current.markChannelRead(1, 149));
    act(() => result.current.markChannelRead(1, 130)); // never back
    expect(mark).toHaveBeenCalledTimes(1);
    expect(result.current.lastReadByChannel[1]).toBe(149);

    const socket = MockWebSocket.sockets[MockWebSocket.sockets.length - 1]!;
    socket.emit({ type: 'chat:typing', channelId: 1, userId: 9, username: 'beto' });
    expect(result.current.typingStore.get()[1]).toEqual([expect.objectContaining({ userId: 9, username: 'beto' })]);
    socket.emit({ type: 'chat:message', message: msg({ id: 200 }) });
    expect(result.current.typingStore.get()[1]).toEqual([]);

    act(() => result.current.sendTyping(1));
    expect(socket.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'chat:typing', channelId: 1 }));
  });
});
