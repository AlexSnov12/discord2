import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { MentionWordsPanel, checkMentionWord } from '../src/components/MentionWordsPanel.js';
import { TextChat } from '../src/components/TextChat.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import type { ChatMessage } from '../src/types/discord.js';
import { mentionsEveryone, renderChatText } from '../src/utils/chatMarkdown.js';
import { feedback } from '../src/utils/feedback.js';
import { getMentionWords, resetMentionWordsForTests, setMentionWords } from '../src/utils/mentionWords.js';

vi.mock('../src/utils/feedback.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/feedback.js')>();
  return { ...actual, feedback: vi.fn() };
});

const channel = { id: 1, name: 'general', type: 'text' as const };
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 1, channelId: 1, userId: 9, username: 'beto', content: 'hola', createdAt: Date.now(), ...over,
});

beforeEach(() => {
  resetMentionWordsForTests();
  vi.mocked(feedback).mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('highlighting the words for everyone', () => {
  it('highlights any configured word like a mention of oneself, keeping the word as typed', () => {
    const everyone = new Set(['all', 'todos', 'raza']);
    const { container } = render(<p>{renderChatText('a cenar @Todos y @raza, no @allison', { everyone, mentionable: new Set(['beto']) })}</p>);
    const spans = [...container.querySelectorAll('.md-mention')];
    expect(spans.map((s) => s.textContent)).toEqual(['@Todos', '@raza']);
    for (const s of spans) expect(s).toHaveClass('me', 'everyone');
  });

  it('detects the words in any case, as whole words, outside code', () => {
    expect(mentionsEveryone('@URF ven', ['urf'])).toBe(true);
    expect(mentionsEveryone('@urfa', ['urf'])).toBe(false);
    expect(mentionsEveryone('`@urf`', ['urf'])).toBe(false);
    expect(mentionsEveryone('@all', [])).toBe(false);
  });

  it('marks the message row of others and follows a live change of the list', () => {
    const { container } = render(
      <TextChat channel={channel} messages={[msg({ content: 'oigan @raza' })]} onlineUsers={[]} wsConnected currentUserId={7} onSendMessage={vi.fn()} />,
    );
    const row = () => container.querySelector('[data-message-id="1"]')!;
    expect(row()).not.toHaveClass('mentions-me'); // default list: only «all»
    act(() => setMentionWords(['all', 'raza']));
    expect(row()).toHaveClass('mentions-me');
    expect(row().querySelector('.md-mention.everyone')).toHaveTextContent('@raza');
  });

  it('offers the words first in the @ autocomplete', () => {
    setMentionWords(['todos', 'tropa']);
    render(
      <TextChat channel={channel} messages={[msg({ username: 'tomas' })]} onlineUsers={[]} wsConnected currentUserId={7} onSendMessage={vi.fn()} />,
    );
    const box = screen.getByRole('textbox', { name: /mensaje para/i }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'hey @t', selectionStart: 6 } });
    const options = screen.getAllByRole('option').map((o) => o.textContent);
    expect(options).toEqual(['@todosavisa a todos', '@tropaavisa a todos', '@tomas']);
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(box.value).toBe('hey @todos ');
  });
});

describe('store: words from the server and the mention ring', () => {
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

  it('takes the list from hello and mentions:updated, and rings «mention» for a message to everyone', async () => {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'member' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([channel, { id: 2, name: 'otro', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    const socket = MockWebSocket.sockets.at(-1)!;

    socket.emit({ type: 'hello', user: { id: 1, username: 'alex' }, mentionsEveryone: ['all', 'urf'] });
    expect(getMentionWords()).toEqual(['all', 'urf']);
    socket.emit({ type: 'mentions:updated', everyone: ['todos'] });
    expect(getMentionWords()).toEqual(['todos']);

    // In another channel (not on screen): to everyone rings «mention», a plain one «message».
    socket.emit({ type: 'chat:message', message: msg({ id: 10, channelId: 2, content: 'oigan @todos' }), mentionsEveryone: true });
    socket.emit({ type: 'chat:message', message: msg({ id: 11, channelId: 2, content: 'nada' }), mentionsEveryone: false });
    socket.emit({ type: 'chat:message', message: msg({ id: 12, channelId: 2, content: 'eh @alex' }), mentionsEveryone: false });
    expect(vi.mocked(feedback).mock.calls.map((c) => c[0])).toEqual(['mention', 'message', 'mention']);
    expect(result.current.unreadByChannel[2]).toBe(3);
  });
});

describe('admin editor', () => {
  it('validates like the server', () => {
    expect(checkMentionWord('@Todos', ['all'])).toEqual({ word: 'todos' });
    expect(checkMentionWord('la raza', [])).toEqual({ error: expect.stringMatching(/sin espacios/) });
    expect(checkMentionWord('hola!', [])).toEqual({ error: expect.stringMatching(/letras/) });
    expect(checkMentionWord('all', ['all'])).toEqual({ error: expect.stringMatching(/ya está/) });
    expect(checkMentionWord('x', Array.from({ length: 10 }, (_, i) => `w${i}`))).toEqual({ error: expect.stringMatching(/Como mucho 10/) });
  });

  it('adds, removes and saves the list; shows what the server refuses', async () => {
    vi.spyOn(api, 'getMentionWords').mockResolvedValue(['all']);
    const update = vi.spyOn(api, 'updateMentionWords').mockImplementation(async (words) => words);
    render(<MentionWordsPanel />);
    const input = screen.getByRole('textbox', { name: /Añadir palabra/ });
    const save = screen.getByRole('button', { name: 'Guardar palabras' });
    expect(save).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Quitar @all' })).toBeDisabled(); // at least one stays

    fireEvent.change(input, { target: { value: 'la raza' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent(/sin espacios/);

    fireEvent.change(input, { target: { value: '@Todos' } });
    fireEvent.click(screen.getByRole('button', { name: 'Añadir' }));
    fireEvent.change(input, { target: { value: 'urf' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Quitar @all' }));
    const list = screen.getByRole('list', { name: 'Palabras para mencionar a todos' });
    expect(list).toHaveTextContent('@todos@urf');

    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledWith(['todos', 'urf']));
    expect(await screen.findByRole('status')).toHaveTextContent('Guardado');
    expect(getMentionWords()).toEqual(['todos', 'urf']);

    update.mockRejectedValueOnce(new Error('«@beto» ya es el nombre de alguien: elige otra palabra'));
    fireEvent.change(input, { target: { value: 'beto' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar palabras' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ya es el nombre de alguien');
  });
});
