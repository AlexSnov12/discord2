import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_REACTION_DISPLAY_MS,
  REACTION_DISPLAY_MS,
  REACTION_LEAVE_MS,
  reactionDurationMs,
  StickerReactionLayer,
} from '../src/components/StickerReactionLayer.js';
import { TextChat } from '../src/components/TextChat.js';
import type { ChatMessage, StickerReaction } from '../src/types/discord.js';
import { resetChatStickerSoundForTests } from '../src/utils/chatStickerSound.js';
import { resetStickerAnimationForTests, stickerAnimationMs, webpAnimationMs } from '../src/utils/stickerAnimation.js';
import { resetStickerSoundForTests } from '../src/utils/stickerSound.js';

/** A minimal animated WebP: VP8X + ANIM + one ANMF per frame duration (odd payloads padded). */
function animatedWebp(frameDurations: number[], oddPayload = false): Uint8Array {
  const chunks: number[][] = [];
  const chunk = (id: string, payload: number[]) => {
    const size = payload.length;
    const head = [...id].map((c) => c.charCodeAt(0));
    chunks.push([...head, size & 255, (size >> 8) & 255, (size >> 16) & 255, size >>> 24, ...payload, ...(size & 1 ? [0] : [])]);
  };
  chunk('VP8X', [0x02, 0, 0, 0, 9, 0, 0, 9, 0, 0]);
  chunk('ANIM', [0, 0, 0, 0, 0, 0]);
  for (const d of frameDurations) {
    // X, Y, width-1, height-1 (3 bytes each), duration (3 bytes), flags, then frame data.
    chunk('ANMF', [0, 0, 0, 0, 0, 0, 9, 0, 0, 9, 0, 0, d & 255, (d >> 8) & 255, (d >> 16) & 255, 0, ...(oddPayload ? [1] : [1, 2])]);
  }
  const body = chunks.flat();
  const size = body.length + 4;
  return new Uint8Array([..."RIFF"].map((c) => c.charCodeAt(0)).concat([size & 255, (size >> 8) & 255, (size >> 16) & 255, size >>> 24], [..."WEBP"].map((c) => c.charCodeAt(0)), body));
}

describe('webpAnimationMs', () => {
  it('adds up the frame durations of an animated WebP', () => {
    expect(webpAnimationMs(animatedWebp([90, 90, 120]))).toBe(300);
    expect(webpAnimationMs(animatedWebp([90, 90, 120], true))).toBe(300); // padded odd chunks
    expect(webpAnimationMs(animatedWebp([0, 10, 50]))).toBe(250); // ≤10 ms plays as 100 ms
  });

  it('answers null for still images and garbage', () => {
    expect(webpAnimationMs(animatedWebp([]))).toBeNull();
    expect(webpAnimationMs(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(webpAnimationMs(new TextEncoder().encode('RIFF....WEBPVP8 '))).toBeNull();
  });
});

describe('reactionDurationMs', () => {
  it('lasts as long as the sticker, between the minimum and the cap', () => {
    expect(reactionDurationMs(null, null)).toBe(REACTION_DISPLAY_MS);
    expect(reactionDurationMs(900, null)).toBe(REACTION_DISPLAY_MS);
    expect(reactionDurationMs(9932, null)).toBe(9932);
    expect(reactionDurationMs(5790, 5799)).toBe(5799);
    expect(reactionDurationMs(null, 7000)).toBe(7000);
    expect(reactionDurationMs(60_000, 30_000)).toBe(MAX_REACTION_DISPLAY_MS);
    expect(MAX_REACTION_DISPLAY_MS).toBe(15_000);
  });
});

const webpResponse = (durations: number[]) =>
  new Response(animatedWebp(durations) as BodyInit, { status: 200, headers: { 'content-type': 'image/webp' } });

describe('sticker reactions last as long as the sticker', () => {
  let listener: (r: StickerReaction) => void = () => undefined;
  const subscribe = (l: (r: StickerReaction) => void) => {
    listener = l;
    return () => undefined;
  };
  const reaction = (over: Partial<StickerReaction>): StickerReaction => ({
    reactionId: `r${Math.random()}`, voiceChannelId: 1, userId: 1, username: 'ana', stickerId: 'aaaaaaaa-0001',
    animated: false, hasSound: false, soundMs: null, sentAtMs: 0, ...over,
  });
  const figure = () => screen.queryByRole('img')?.closest('figure') ?? null;

  beforeEach(() => {
    vi.useFakeTimers();
    resetStickerAnimationForTests();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(webpResponse(Array(70).fill(100)))));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stays for the whole sound (not only 4 s)', () => {
    render(<StickerReactionLayer subscribe={subscribe} soundsEnabled={false} />);
    act(() => listener(reaction({ hasSound: true, soundMs: 9932 })));
    act(() => void vi.advanceTimersByTime(9900));
    expect(figure()).not.toHaveClass('leaving');
    act(() => void vi.advanceTimersByTime(40));
    expect(figure()).toHaveClass('leaving');
    act(() => void vi.advanceTimersByTime(REACTION_LEAVE_MS));
    expect(figure()).toBeNull();
  });

  it('stays for one loop of a longer animation, measured from the image', async () => {
    render(<StickerReactionLayer subscribe={subscribe} soundsEnabled={false} />);
    act(() => listener(reaction({ animated: true })));
    // Loading and measuring the image happens while time runs (jsdom's FileReader uses timers).
    await act(async () => void (await vi.advanceTimersByTimeAsync(3900)));
    const measured = stickerAnimationMs('aaaaaaaa-0001');
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)));
    expect(await measured).toBe(7000);
    await act(async () => void (await vi.advanceTimersByTimeAsync(2950))); // 6900 ms in all
    expect(figure()).not.toHaveClass('leaving');
    await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
    expect(figure()).toHaveClass('leaving');
  });
});

describe('chat sticker animation restarts with its sound', () => {
  class FakeAudioContext {
    state = 'running';
    destination = {};
    resume = vi.fn(() => Promise.resolve());
    decodeAudioData = vi.fn(() => Promise.resolve({ duration: 1, length: 4800, numberOfChannels: 1 }));
    createBufferSource() {
      return { buffer: null, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), onended: null as (() => void) | null };
    }
    createGain() {
      return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    }
  }
  const STICKER = 'aaaaaaaa-0001';
  const message: ChatMessage = {
    id: 1, channelId: 5, userId: 2, username: 'bea', content: '', attachmentUrl: `/api/stickers/${STICKER}/image`, createdAt: 1,
  };
  let urls = 0;
  const revoke = vi.fn();

  beforeEach(() => {
    resetStickerSoundForTests();
    resetChatStickerSoundForTests();
    resetStickerAnimationForTests();
    localStorage.clear();
    urls = 0;
    revoke.mockClear();
    Object.defineProperty(window, 'AudioContext', { value: FakeAudioContext, configurable: true });
    Object.defineProperty(URL, 'createObjectURL', { value: () => `blob:sticker-${++urls}`, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revoke, configurable: true });
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.endsWith('/sound')) return Promise.resolve(new Response(new ArrayBuffer(8), { status: 200 }));
      if (url.endsWith('/image')) return Promise.resolve(webpResponse([100, 100]));
      if (url === `/api/stickers/${STICKER}`) {
        return Promise.resolve(new Response(JSON.stringify({ sticker: { id: STICKER, animated: true, hasSound: true, soundMs: 200 } }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }));
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows a fresh copy of the image (frame 0) each time the sound starts', async () => {
    render(<TextChat channel={{ id: 5, name: 'general', type: 'text' }} messages={[message]} onlineUsers={[]} wsConnected onSendMessage={() => undefined} />);
    const img = screen.getByRole('img', { name: 'Sticker' });
    expect(img).toHaveAttribute('src', `/api/stickers/${STICKER}/image`);

    fireEvent.click(await screen.findByRole('button', { name: 'Reproducir el sonido del sticker' }));
    await vi.waitFor(() => expect(img).toHaveAttribute('src', 'blob:sticker-1'));

    // Ends (the fake source never fires on its own), then plays again: a new copy, the old one freed.
    await act(async () => {
      const { playStickerSound } = await import('../src/utils/stickerSound.js');
      await playStickerSound(STICKER, 2); // cuts the first one (same sender), which reports its end
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Reproducir el sonido del sticker' }));
    await vi.waitFor(() => expect(img).toHaveAttribute('src', 'blob:sticker-2'));
    expect(revoke).toHaveBeenCalledWith('blob:sticker-1');
  });
});
