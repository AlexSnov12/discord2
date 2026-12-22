import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { TextChat } from '../src/components/TextChat.js';
import { clearChatDrafts, getChatScrollSpot } from '../src/state/chatDrafts.js';
import { CACHED_CHANNEL_LIMIT } from '../src/state/chatHistoryCache.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { ChatMessage } from '../src/types/discord.js';

class MockWebSocket {
  static sockets: MockWebSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    MockWebSocket.sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }));
  }
  drop() {
    this.readyState = 3;
    act(() => this.onclose?.({ code: 1006, reason: '' }));
  }
}

const msg = (id: number, channelId: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id, channelId, userId: 9, username: 'beto', content: `m${id}`, createdAt: 1000 + id, ...over,
});

describe('chat history cache (store)', () => {
  const channels = Array.from({ length: CACHED_CHANNEL_LIMIT + 1 }, (_, i) => ({ id: i + 1, name: `c${i + 1}`, type: 'text' as const }));
  let server: Map<number, ChatMessage[]>;
  let getMessages: { mock: { calls: Array<[number, number?]> } };
  const socket = () => MockWebSocket.sockets[MockWebSocket.sockets.length - 1]!;
  const fullLoads = (channelId: number) => getMessages.mock.calls.filter(([id, before]) => id === channelId && before === undefined).length;

  async function setup() {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue(channels);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    server = new Map(channels.map((c) => [c.id, [msg(c.id * 100 + 1, c.id), msg(c.id * 100 + 2, c.id)]]));
    getMessages = vi.spyOn(api, 'getChannelMessages').mockImplementation(async (id) => [...(server.get(id) ?? [])]);
    const hook = renderHook(() => useRoomStore());
    await waitFor(() => expect(hook.result.current.wsStatus).toBe('connected'));
    await waitFor(() => expect(hook.result.current.historyByChannel[1]?.loaded).toBe(true));
    return hook;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('coming back to a channel (from another channel or another view) asks for nothing', async () => {
    const { result } = await setup();
    act(() => result.current.selectTextChannel(2));
    await waitFor(() => expect(result.current.historyByChannel[2]?.loaded).toBe(true));
    act(() => result.current.selectTextChannel(1));
    act(() => result.current.setActiveView('voice'));
    act(() => result.current.setActiveView('chat'));
    act(() => result.current.selectTextChannel(2));
    act(() => result.current.selectTextChannel(1));
    await act(async () => undefined);
    expect(fullLoads(1)).toBe(1);
    expect(fullLoads(2)).toBe(1);
    expect(result.current.messagesByChannel[1]?.map((m) => m.id)).toEqual([101, 102]);
  });

  it('messages, edits and deletions that arrive while away are there on return, without duplicates', async () => {
    const { result } = await setup();
    act(() => result.current.selectTextChannel(2));
    await waitFor(() => expect(result.current.historyByChannel[2]?.loaded).toBe(true));

    const live = msg(103, 1);
    socket().emit({ type: 'chat:message', message: live });
    socket().emit({ type: 'chat:message', message: live }); // delivered twice
    socket().emit({ type: 'chat:edited', channelId: 1, messageId: 101, content: 'editado', editedAt: 5 });
    socket().emit({ type: 'chat:deleted', channelId: 1, messageId: 102 });

    act(() => result.current.selectTextChannel(1));
    await act(async () => undefined);
    expect(fullLoads(1)).toBe(1);
    expect(result.current.messagesByChannel[1]?.map((m) => [m.id, m.content])).toEqual([[101, 'editado'], [103, 'm103']]);
  });

  it('drops the least recently visited channel past the limit, and only that one is asked again', async () => {
    const { result } = await setup();
    for (const { id } of channels.slice(1)) {
      act(() => result.current.selectTextChannel(id));
      await waitFor(() => expect(result.current.historyByChannel[id]?.loaded).toBe(true));
    }
    expect(Object.keys(result.current.messagesByChannel)).toHaveLength(CACHED_CHANNEL_LIMIT);
    expect(result.current.messagesByChannel[1]).toBeUndefined(); // the oldest visit

    act(() => result.current.selectTextChannel(2)); // still cached
    await act(async () => undefined);
    expect(fullLoads(2)).toBe(1);
    act(() => result.current.selectTextChannel(1)); // evicted: loaded again
    await waitFor(() => expect(result.current.historyByChannel[1]?.loaded).toBe(true));
    expect(fullLoads(1)).toBe(2);
  });

  it('after a reconnect the cache is still shown at once and each channel is re-read once, on its next visit', async () => {
    const { result } = await setup();
    act(() => result.current.selectTextChannel(2));
    await waitFor(() => expect(result.current.historyByChannel[2]?.loaded).toBe(true));

    server.set(1, [msg(101, 1, { content: 'editado en el corte' }), msg(104, 1)]); // 102 deleted, 104 new
    socket().drop();
    await waitFor(() => expect(MockWebSocket.sockets).toHaveLength(2), { timeout: 3000 });
    await waitFor(() => expect(fullLoads(2)).toBe(2)); // the channel on screen
    expect(result.current.historyByChannel[1]).toMatchObject({ loaded: true, stale: true });
    expect(result.current.messagesByChannel[1]).toHaveLength(2); // still there to show

    act(() => result.current.selectTextChannel(1));
    await waitFor(() => expect(result.current.historyByChannel[1]?.stale).toBeFalsy());
    expect(fullLoads(1)).toBe(2);
    expect(result.current.messagesByChannel[1]?.map((m) => [m.id, m.content])).toEqual([[101, 'editado en el corte'], [104, 'm104']]);
    act(() => result.current.selectTextChannel(2));
    act(() => result.current.selectTextChannel(1));
    await act(async () => undefined);
    expect(fullLoads(1)).toBe(2);
  });
});

describe('reading position', () => {
  const ROW = 100;
  const FEED_HEIGHT = 300;
  const tops = new WeakMap<Element, number>();
  const rowsOf = (feed: Element) => Array.from(feed.querySelectorAll('[data-message-id]'));

  beforeEach(() => {
    clearChatDrafts();
    // jsdom has no layout: rows of 100px stacked in a 300px feed with a working scrollTop.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('message-feed') ? rowsOf(this).length * ROW : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('message-feed') ? FEED_HEIGHT : 0;
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
      const max = Math.max(0, rowsOf(this).length * ROW - FEED_HEIGHT);
      tops.set(this, Math.max(0, Math.min(v, max)));
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const feed = this.closest('.message-feed');
      if (!feed || this === feed) return { top: 0, bottom: FEED_HEIGHT, left: 0, right: 0, width: 0, height: FEED_HEIGHT, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      const index = rowsOf(feed).indexOf(this);
      const top = index * ROW - (tops.get(feed) ?? 0);
      return { top, bottom: top + ROW, left: 0, right: 0, width: 0, height: ROW, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const a = { id: 1, name: 'a', type: 'text' as const };
  const b = { id: 2, name: 'b', type: 'text' as const };
  const listA = Array.from({ length: 20 }, (_, i) => msg(i + 1, 1, { userId: 1 }));
  const listB = Array.from({ length: 5 }, (_, i) => msg(100 + i, 2, { userId: 1 }));
  const view = (channel: typeof a, messages: ChatMessage[]) => (
    <TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected currentUserId={1} onSendMessage={vi.fn()} />
  );
  const feed = () => document.querySelector('.message-feed') as HTMLElement;
  const scrollTo = (top: number) => {
    feed().scrollTop = top;
    act(() => void feed().dispatchEvent(new Event('scroll')));
  };

  it('comes back to the message that was being read (another channel or another view in between)', () => {
    const { rerender, unmount } = render(view(a, listA));
    expect(feed().scrollTop).toBe(1700); // opens at the bottom
    scrollTo(750); // reading message 8, 50px above the top edge

    rerender(view(b, listB));
    expect(getChatScrollSpot(1)).toEqual({ anchorId: 8, offset: -50 });
    rerender(view(a, listA));
    expect(feed().scrollTop).toBe(750);

    // Leaving the chat view (unmount) and coming back.
    scrollTo(420);
    unmount();
    render(view(a, [...listA, msg(21, 1, { userId: 9 })])); // something new arrived meanwhile
    expect(feed().scrollTop).toBe(420);
  });

  it('a channel left at the bottom opens at the bottom again', () => {
    const { rerender } = render(view(a, listA));
    scrollTo(750);
    scrollTo(1700);
    rerender(view(b, listB));
    expect(getChatScrollSpot(1)).toBeUndefined();
    rerender(view(a, [...listA, msg(21, 1, { userId: 1 })]));
    expect(feed().scrollTop).toBe(1800);
  });
});
