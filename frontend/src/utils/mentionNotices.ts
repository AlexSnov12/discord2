import { useSyncExternalStore } from 'react';
import { isAndroidShell } from './androidShell.js';
import { mentionsUser } from './chatMarkdown.js';
import { showDesktopWindow } from './desktopShell.js';
import { getFeedbackPrefs } from './feedback.js';
import { getAppWindowVisible } from './windowVisibility.js';

/**
 * System notices for mentions in the desktop app and the browser (A8): the same rules as the phone
 * pushes (`backend/src/push.ts`) — someone mentions you, replies to you or calls everyone — but
 * only while no screen of this app is on view, and never with «No molestar» on. Android already
 * gets them as ntfy pushes, so nothing here runs there.
 */

export type MentionKind = 'mention' | 'reply' | 'everyone';

export interface IncomingMessage {
  userId: number;
  username: string;
  content: string;
  reply?: { userId: number } | null;
}

/** Why this message concerns `me`, or null. Mention wins over reply, reply over «@todos». */
export function mentionKind(
  msg: IncomingMessage,
  me: { id: number; username: string },
  mentionsEveryone: boolean,
): MentionKind | null {
  if (msg.userId === me.id) return null;
  if (mentionsUser(msg.content, me.username)) return 'mention';
  if (msg.reply?.userId === me.id) return 'reply';
  if (mentionsEveryone) return 'everyone';
  return null;
}

const TITLES: Record<MentionKind, (author: string, channel: string) => string> = {
  mention: (a, c) => `${a} te mencionó en #${c}`,
  reply: (a, c) => `${a} te respondió en #${c}`,
  everyone: (a, c) => `${a} avisó a todos en #${c}`,
};

const BODY_MAX = 180;

export function noticeText(kind: MentionKind, author: string, channel: string, content: string) {
  const text = content.replace(/\s+/g, ' ').trim();
  return {
    title: TITLES[kind](author, channel),
    body: text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 1)}…` : text || 'Archivo adjunto',
  };
}

// --- preference ------------------------------------------------------------------------------

const PREF_KEY = 'discord2.mentionNotices';
const listeners = new Set<() => void>();

function notificationApi(): typeof Notification | null {
  return typeof window !== 'undefined' && 'Notification' in window ? window.Notification : null;
}

/** Wanted by the user (on by default; the browser still needs its permission). */
export function mentionNoticesWanted(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) !== 'off';
  } catch {
    return true;
  }
}

export type NoticeState = 'unsupported' | 'off' | 'blocked' | 'ask' | 'on';

export function mentionNoticeState(): NoticeState {
  const api = notificationApi();
  if (!api || isAndroidShell()) return 'unsupported';
  if (!mentionNoticesWanted()) return 'off';
  if (api.permission === 'denied') return 'blocked';
  return api.permission === 'granted' ? 'on' : 'ask';
}

/** Turns the notices on or off; turning them on asks the browser (call it from a click). */
export async function setMentionNotices(on: boolean): Promise<void> {
  try {
    localStorage.setItem(PREF_KEY, on ? 'on' : 'off');
  } catch {
    // storage unavailable
  }
  const api = notificationApi();
  if (on && api && api.permission === 'default') await api.requestPermission().catch(() => undefined);
  listeners.forEach((l) => l());
}

export function useMentionNoticeState(): NoticeState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    mentionNoticeState,
    () => 'unsupported' as NoticeState,
  );
}

// --- showing ---------------------------------------------------------------------------------

/**
 * Shows a system notice for this message if it concerns the user, the window is out of view and
 * notices are on. Clicking it brings the app to the front and opens the channel. Never throws.
 */
export function maybeNotifyMention(
  kind: MentionKind | null,
  args: { author: string; channelName: string; content: string; channelId: number; onOpen: (channelId: number) => void },
): boolean {
  try {
    if (!kind || getAppWindowVisible() || mentionNoticeState() !== 'on') return false;
    if (getFeedbackPrefs().doNotDisturb) return false;
    const api = notificationApi()!;
    const { title, body } = noticeText(kind, args.author, args.channelName, args.content);
    // Same tag per channel: a burst of mentions replaces the notice instead of piling up.
    const n = new api(title, { body, tag: `discord2-chat-${args.channelId}`, icon: '/icon-192.png' });
    n.onclick = () => {
      if (!showDesktopWindow()) window.focus();
      args.onOpen(args.channelId);
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}
