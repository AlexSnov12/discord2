import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maybeNotifyMention, mentionKind, mentionNoticeState, noticeText, setMentionNotices } from '../src/utils/mentionNotices.js';
import { setFeedbackPrefs, getFeedbackPrefs } from '../src/utils/feedback.js';

const me = { id: 1, username: 'alex' };
const msg = (over: Partial<Parameters<typeof mentionKind>[0]> = {}) => ({ userId: 2, username: 'bea', content: 'hola', ...over });

class FakeNotification {
  static permission: NotificationPermission = 'granted';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  constructor(public title: string, public options: NotificationOptions) {
    FakeNotification.shown.push(this);
  }
  close() {}
}

describe('mention notices', () => {
  beforeEach(() => {
    FakeNotification.shown = [];
    FakeNotification.permission = 'granted';
    vi.stubGlobal('Notification', FakeNotification);
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setFeedbackPrefs({ ...getFeedbackPrefs(), doNotDisturb: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  });

  it('same rules as the phone pushes', () => {
    expect(mentionKind(msg({ content: 'oye @alex mira' }), me, false)).toBe('mention');
    expect(mentionKind(msg({ reply: { userId: 1 } }), me, false)).toBe('reply');
    expect(mentionKind(msg(), me, true)).toBe('everyone');
    expect(mentionKind(msg(), me, false)).toBeNull();
    expect(mentionKind(msg({ userId: 1, content: '@alex' }), me, true)).toBeNull();
    expect(noticeText('reply', 'bea', 'general', '').body).toBe('Archivo adjunto');
    expect(noticeText('mention', 'bea', 'general', 'x'.repeat(300)).body).toHaveLength(180);
  });

  it('only out of view, with notices on and without «No molestar»', () => {
    const args = { author: 'bea', channelName: 'general', content: 'hola @alex', channelId: 5, onOpen: vi.fn() };
    expect(maybeNotifyMention('mention', args)).toBe(false); // window on view
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    expect(maybeNotifyMention(null, args)).toBe(false);
    expect(maybeNotifyMention('mention', args)).toBe(true);
    expect(FakeNotification.shown[0]!.title).toBe('bea te mencionó en #general');
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    FakeNotification.shown[0]!.onclick!();
    expect(args.onOpen).toHaveBeenCalledWith(5);
    setFeedbackPrefs({ ...getFeedbackPrefs(), doNotDisturb: true });
    expect(maybeNotifyMention('mention', args)).toBe(false);
  });

  it('turning them on asks the browser; off is remembered', async () => {
    FakeNotification.permission = 'default';
    expect(mentionNoticeState()).toBe('ask');
    await setMentionNotices(true);
    expect(FakeNotification.requestPermission).toHaveBeenCalled();
    await setMentionNotices(false);
    expect(mentionNoticeState()).toBe('off');
  });
});
