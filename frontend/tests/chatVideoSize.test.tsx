import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type ChatFileMeta } from '../src/api/client.js';
import {
  ChatFileCard,
  FALLBACK_VIDEO_RATIO,
  resetChatFileCachesForTests,
  videoRatioFor,
} from '../src/components/ChatFileCard.js';
import { TextChat } from '../src/components/TextChat.js';
import { clearChatDrafts } from '../src/state/chatDrafts.js';
import type { ChatMessage } from '../src/types/discord.js';

const URL_A = '/api/files/aaaaaaaa-0001';
const videoMeta = (over: Partial<ChatFileMeta> = {}): ChatFileMeta => ({
  id: 'aaaaaaaa-0001', name: 'clip.mp4', size: 1000, folder: 'memes', createdAt: 1, kind: 'video', mimeType: 'video/mp4', ...over,
});
const ratioOf = (el: Element) => Number((el as HTMLElement).style.getPropertyValue('--video-ratio'));

beforeEach(() => resetChatFileCachesForTests());
afterEach(() => vi.restoreAllMocks());

describe('chat video keeps its size before loading', () => {
  it('reserves the size the server measured', async () => {
    vi.spyOn(api, 'getChatFileMeta').mockResolvedValue(videoMeta({ width: 1080, height: 1920 }));
    const { container } = render(<ChatFileCard url={URL_A} />);
    const wrap = await screen.findByLabelText('Vídeo clip.mp4').then((v) => v.closest('.chat-video-wrap')!);
    expect(ratioOf(wrap)).toBeCloseTo(1080 / 1920);
    expect(wrap).toHaveAttribute('data-media-pending'); // until loadedmetadata
    fireEvent.loadedMetadata(container.querySelector('video')!);
    expect(wrap).not.toHaveAttribute('data-media-pending');
  });

  it('without a server size: a fixed 16:9 box, and the measured ratio the next time it mounts', async () => {
    vi.spyOn(api, 'getChatFileMeta').mockResolvedValue(videoMeta());
    const first = render(<ChatFileCard url={URL_A} />);
    const video = (await screen.findByLabelText('Vídeo clip.mp4')) as HTMLVideoElement;
    const wrap = video.closest('.chat-video-wrap')!;
    expect(ratioOf(wrap)).toBeCloseTo(FALLBACK_VIDEO_RATIO);
    Object.defineProperty(video, 'videoWidth', { value: 480 });
    Object.defineProperty(video, 'videoHeight', { value: 640 });
    fireEvent.loadedMetadata(video);
    expect(ratioOf(wrap)).toBeCloseTo(FALLBACK_VIDEO_RATIO); // does not jump while on screen
    first.unmount();

    // Back to the channel: metadata comes from memory (no request, no small card first).
    const meta = vi.mocked(api.getChatFileMeta);
    meta.mockClear();
    render(<ChatFileCard url={URL_A} />);
    const again = screen.getByLabelText('Vídeo clip.mp4').closest('.chat-video-wrap')!;
    expect(ratioOf(again)).toBeCloseTo(480 / 640);
    expect(meta).not.toHaveBeenCalled();
  });

  it('picks the ratio: server, then measured, then 16:9', () => {
    expect(videoRatioFor(URL_A, videoMeta({ width: 640, height: 480 }))).toBeCloseTo(4 / 3);
    expect(videoRatioFor(URL_A, videoMeta({ width: 0, height: 0 }))).toBeCloseTo(16 / 9);
  });

  it('marks the card while its metadata is loading', () => {
    vi.spyOn(api, 'getChatFileMeta').mockReturnValue(new Promise(() => undefined));
    const { container } = render(<ChatFileCard url={URL_A} />);
    expect(container.querySelector('.chat-file-card')).toHaveAttribute('data-media-pending');
  });
});

describe('reading spot while media above it loads', () => {
  const FEED_HEIGHT = 300;
  const ROW = 100;
  const tops = new WeakMap<Element, number>();
  /** Extra height of a row (a video growing inside it). */
  const grown = new Map<number, number>();
  const rowsOf = (feed: Element) => Array.from(feed.querySelectorAll<HTMLElement>('[data-message-id]'));
  const heightOf = (row: HTMLElement) => ROW + (grown.get(Number(row.dataset.messageId)) ?? 0);
  const contentHeight = (feed: Element) => rowsOf(feed).reduce((sum, r) => sum + heightOf(r), 0);
  let resizeCallbacks: Array<() => void> = [];

  beforeEach(() => {
    clearChatDrafts();
    grown.clear();
    resizeCallbacks = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resizeCallbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('message-feed') ? contentHeight(this) : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('message-feed') ? FEED_HEIGHT : 0;
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
      tops.set(this, Math.max(0, Math.min(v, Math.max(0, contentHeight(this) - FEED_HEIGHT))));
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const feed = this.closest('.message-feed');
      if (!feed || this === feed) return { top: 0, bottom: FEED_HEIGHT, left: 0, right: 0, width: 0, height: FEED_HEIGHT, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      let top = -(tops.get(feed) ?? 0);
      for (const r of rowsOf(feed)) {
        if (r === this) break;
        top += heightOf(r);
      }
      const h = this instanceof HTMLElement ? heightOf(this) : ROW;
      return { top, bottom: top + h, left: 0, right: 0, width: 0, height: h, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const channel = { id: 1, name: 'memes', type: 'text' as const };
  const other = { id: 2, name: 'otro', type: 'text' as const };
  const msg = (id: number, channelId = 1): ChatMessage => ({ id, channelId, userId: 1, username: 'alex', content: `m${id}`, createdAt: 1000 + id });
  const list = Array.from({ length: 20 }, (_, i) => msg(i + 1));
  const view = (c: typeof channel, messages: ChatMessage[]) => (
    <TextChat channel={c} messages={messages} onlineUsers={[]} wsConnected currentUserId={1} onSendMessage={vi.fn()} />
  );
  const feed = () => document.querySelector('.message-feed') as HTMLElement;
  const scrollTo = (top: number) => {
    feed().scrollTop = top;
    act(() => void feed().dispatchEvent(new Event('scroll')));
  };
  const resize = () => act(() => resizeCallbacks.forEach((cb) => cb()));
  /** Something in the feed still has no size (as a video before loadedmetadata). */
  const pendingMedia = () => {
    const el = document.createElement('div');
    el.setAttribute('data-media-pending', '');
    feed().querySelector('[data-message-id="2"]')!.appendChild(el);
    return el;
  };

  it('keeps the message in place past the first 2 s while media above is still loading', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { rerender } = render(view(channel, list));
    scrollTo(750); // reading message 8
    rerender(view(other, [msg(100, 2)]));
    rerender(view(channel, list));
    expect(feed().scrollTop).toBe(750);
    const pending = pendingMedia();

    vi.setSystemTime(Date.now() + 5000);
    grown.set(2, 200); // a video above finally gets its size
    resize();
    expect(feed().scrollTop).toBe(950); // message 8 still at the same height

    // Everything loaded and the first 2 s are over: content growing above no longer moves the view.
    pending.remove();
    grown.set(3, 100);
    resize();
    expect(feed().scrollTop).toBe(950);
  });

  it('lets go as soon as the reader scrolls', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { rerender } = render(view(channel, list));
    scrollTo(750);
    rerender(view(other, [msg(100, 2)]));
    rerender(view(channel, list));
    pendingMedia();
    fireEvent.wheel(feed());
    grown.set(2, 200);
    resize();
    expect(feed().scrollTop).toBe(750);
  });
});
