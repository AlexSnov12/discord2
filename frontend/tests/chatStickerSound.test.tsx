import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextChat } from '../src/components/TextChat.js';
import type { ChatMessage } from '../src/types/discord.js';
import {
  LIVE_STICKER_MAX_AGE_MS,
  liveStickerMessages,
  resetChatStickerSoundForTests,
  STICKER_REPLAY_TIMES,
  stickerIdFromUrl,
} from '../src/utils/chatStickerSound.js';
import { playStickerSound, resetStickerSoundForTests, setStickerSoundPrefs } from '../src/utils/stickerSound.js';

interface FakeSource {
  buffer: unknown;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
}
let sources: FakeSource[] = [];

class FakeAudioContext {
  state = 'running';
  destination = {};
  resume = vi.fn(() => Promise.resolve());
  decodeAudioData = vi.fn(() => Promise.resolve({ duration: 1, length: 4800, numberOfChannels: 1 }));
  createBufferSource() {
    const s: FakeSource = { buffer: null, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), onended: null };
    sources.push(s);
    return s;
  }
  createGain() {
    return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  }
}

const WITH_SOUND = 'aaaaaaaa-0001';
const SILENT = 'bbbbbbbb-0001';
const channel = { id: 5, name: 'general', type: 'text' as const };
const sticker = (id: number, stickerId = WITH_SOUND, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id, channelId: 5, userId: 2, username: 'bea', content: '', attachmentUrl: `/api/stickers/${stickerId}/image`,
  createdAt: Date.now(), ...over,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let fetchMock: ReturnType<typeof vi.fn>;
const soundFetches = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/sound')).length;

function chat(messages: ChatMessage[], soundsEnabled = true) {
  return (
    <TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected onSendMessage={() => undefined} soundsEnabled={soundsEnabled} />
  );
}

beforeEach(() => {
  sources = [];
  localStorage.clear();
  resetStickerSoundForTests();
  resetChatStickerSoundForTests();
  Object.defineProperty(window, 'AudioContext', { value: FakeAudioContext, configurable: true });
  fetchMock = vi.fn((input: string) => {
    const url = String(input);
    if (url.endsWith('/sound')) return Promise.resolve(new Response(new ArrayBuffer(8), { status: 200 }));
    if (url === `/api/stickers/${WITH_SOUND}`) return Promise.resolve(json({ sticker: { id: WITH_SOUND, animated: false, hasSound: true, soundMs: 900 } }));
    if (url === `/api/stickers/${SILENT}`) return Promise.resolve(json({ sticker: { id: SILENT, animated: false, hasSound: false, soundMs: null } }));
    if (url === '/api/stickers/favorites') return Promise.resolve(json({ ids: [], stickers: [] }));
    return Promise.resolve(json({}, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('liveStickerMessages', () => {
  const now = 1_000_000;
  it('only returns recent stickers newer than the tail already seen in the same channel', () => {
    const list = [
      sticker(1, WITH_SOUND, { createdAt: now }),
      sticker(2, WITH_SOUND, { createdAt: now - 1000 }),
      { ...sticker(3), attachmentUrl: '/api/files/x', createdAt: now },
      sticker(4, WITH_SOUND, { createdAt: now - LIVE_STICKER_MAX_AGE_MS - 1 }),
      sticker(5, WITH_SOUND, { createdAt: String(now) }),
    ];
    expect(liveStickerMessages(null, 5, list, now)).toEqual([]); // opening the channel
    expect(liveStickerMessages({ channelId: 9, lastId: 0 }, 5, list, now)).toEqual([]); // switching channels
    expect(liveStickerMessages({ channelId: 5, lastId: 1 }, 5, list, now).map((m) => m.id)).toEqual([2, 5]);
  });

  it('reads the sticker id from the attachment url', () => {
    expect(stickerIdFromUrl(`/api/stickers/${WITH_SOUND}/image`)).toBe(WITH_SOUND);
    expect(stickerIdFromUrl('/api/files/abc')).toBeNull();
    expect(stickerIdFromUrl(null)).toBeNull();
  });
});

describe('playStickerSound repetitions', () => {
  it('plays the clip the requested times in a row and reports the end once', async () => {
    const onEnded = vi.fn();
    expect(await playStickerSound(WITH_SOUND, { times: 3, onEnded })).toBe(true);
    for (let i = 0; i < 3; i++) {
      expect(sources).toHaveLength(i + 1);
      expect(onEnded).not.toHaveBeenCalled();
      sources[i]!.onended?.();
    }
    expect(sources).toHaveLength(3);
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('stops repeating once muted', async () => {
    const first = vi.fn();
    await playStickerSound(WITH_SOUND, { times: 3, onEnded: first });
    setStickerSoundPrefs({ muted: true, volume: 1 });
    sources[0]!.onended?.();
    expect(sources).toHaveLength(1);
    expect(first).toHaveBeenCalledTimes(1);
  });
});

describe('autoplay unlock', () => {
  it('resumes a context created before any user gesture on the first click', async () => {
    const resume = vi.fn(() => Promise.resolve());
    class SuspendedContext extends FakeAudioContext {
      state = 'suspended';
      resume = resume;
    }
    Object.defineProperty(window, 'AudioContext', { value: SuspendedContext, configurable: true });
    await playStickerSound(WITH_SOUND); // a sticker arriving over the WebSocket
    expect(resume).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(document.body);
    expect(resume).toHaveBeenCalledTimes(2);
    fireEvent.pointerDown(document.body); // listeners removed after the first gesture
    expect(resume).toHaveBeenCalledTimes(2);
  });
});

describe('chat stickers with sound', () => {
  it('shows a muted speaker on stickers from history; pressing it plays the sound, then it goes back to muted', async () => {
    render(chat([sticker(1, WITH_SOUND, { createdAt: 1 }), sticker(2, SILENT, { createdAt: 1 })]));
    const button = await screen.findByRole('button', { name: 'Reproducir el sonido del sticker' });
    expect(screen.getAllByRole('button', { name: 'Reproducir el sonido del sticker' })).toHaveLength(1); // not on the silent one
    expect(soundFetches()).toBe(0); // history never plays by itself

    fireEvent.click(button);
    const sounding = await screen.findByRole('button', { name: 'Sonando' });
    expect(sounding).toBeDisabled();
    expect(sources).toHaveLength(1);
    expect(sources[0]!.start).toHaveBeenCalled();

    for (let i = 0; i < STICKER_REPLAY_TIMES; i++) act(() => sources[i]!.onended?.());
    expect(await screen.findByRole('button', { name: 'Reproducir el sonido del sticker' })).toBeEnabled();
  });

  it('two stickers pressed one after the other sound together, each icon following its own sound', async () => {
    render(chat([sticker(1, WITH_SOUND, { createdAt: 1 }), sticker(2, WITH_SOUND, { createdAt: 1 })]));
    const [a, b] = await screen.findAllByRole('button', { name: 'Reproducir el sonido del sticker' });
    fireEvent.click(a!);
    await waitFor(() => expect(sources).toHaveLength(1));
    fireEvent.click(b!);
    await waitFor(() => expect(sources).toHaveLength(2));
    expect(sources[0]!.stop).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: 'Sonando' })).toHaveLength(2);

    act(() => sources[0]!.onended?.());
    expect(screen.getAllByRole('button', { name: 'Sonando' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Reproducir el sonido del sticker' })).toHaveLength(1);
    act(() => sources[1]!.onended?.());
    expect(screen.queryByRole('button', { name: 'Sonando' })).toBeNull();
  });

  it('two stickers arriving live from the same person both sound', async () => {
    const { rerender } = render(chat([]));
    rerender(chat([sticker(2)]));
    rerender(chat([sticker(2), sticker(3)]));
    await waitFor(() => expect(sources).toHaveLength(2));
    expect(sources[0]!.stop).not.toHaveBeenCalled();
  });

  it('plays a sticker once when it arrives while the chat is open', async () => {
    const history = [sticker(1, WITH_SOUND, { createdAt: 1 })];
    const { rerender } = render(chat(history));
    await screen.findByRole('button', { name: 'Reproducir el sonido del sticker' });

    const live = [...history, sticker(2)];
    rerender(chat(live));
    await waitFor(() => expect(sources).toHaveLength(1));
    rerender(chat([...live])); // a later update of the same feed does not replay it
    await screen.findByRole('button', { name: 'Sonando' });
    expect(sources).toHaveLength(1);
    expect(soundFetches()).toBe(1);
  });

  it('a live sticker without sound stays silent', async () => {
    const { rerender } = render(chat([]));
    rerender(chat([sticker(2, SILENT)]));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === `/api/stickers/${SILENT}`)).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    expect(soundFetches()).toBe(0);
  });

  it('respects deafen and the sticker mute of the mixer', async () => {
    const { rerender } = render(chat([], false));
    rerender(chat([sticker(2)], false));
    expect(await screen.findByRole('button', { name: /silenciado/ })).toBeDisabled();
    await new Promise((r) => setTimeout(r, 0));
    expect(sources).toHaveLength(0);

    setStickerSoundPrefs({ muted: true, volume: 1 });
    rerender(chat([sticker(2), sticker(3)]));
    fireEvent.click(screen.getAllByRole('button', { name: 'Reproducir el sonido del sticker' })[0]!);
    await new Promise((r) => setTimeout(r, 0));
    expect(sources).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Sonando' })).toBeNull();
  });
});
