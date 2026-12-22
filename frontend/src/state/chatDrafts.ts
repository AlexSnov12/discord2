import type { ChatMessage } from '../types/discord.js';

/** A file waiting in the composer. */
export interface StagedItem {
  key: number;
  file: File;
  /** Data URL preview for images (already downscaled); absent for other files. */
  preview?: string;
  /** Set once the upload succeeded, so a retry re-sends the message without uploading again. */
  uploadedUrl?: string;
  /** Idempotency key of the message that carries this file (the server ignores a repeated one). */
  clientId: string;
}

/** Everything typed or attached in one channel's composer and not sent (confirmed) yet. */
export interface ChatDraft {
  text: string;
  staged: StagedItem[];
  replyTo: ChatMessage | null;
  /** Idempotency key of the text-only message; dropped when the text changes. */
  textClientId?: string;
}

export const EMPTY_DRAFT: ChatDraft = { text: '', staged: [], replyTo: null };

/**
 * Drafts of the channels that are not on screen. Kept outside React so they survive switching
 * to voice/playlist (which unmounts the chat) and are only dropped on logout.
 */
const drafts = new Map<number, ChatDraft>();

export function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.text && draft.staged.length === 0 && !draft.replyTo;
}

export function getChatDraft(channelId: number): ChatDraft {
  return drafts.get(channelId) ?? EMPTY_DRAFT;
}

export function setChatDraft(channelId: number, draft: ChatDraft): void {
  if (isEmptyDraft(draft)) drafts.delete(channelId);
  else drafts.set(channelId, draft);
}

/**
 * Newest message id of the channels the user left while looking at the bottom of the chat.
 * Coming back counts it as read, so the channel opens exactly at the bottom again even when the
 * read marker on the server is behind (it is moved after a short pause at the bottom).
 */
const leftAtBottom = new Map<number, number>();

export function getChatLeftAtBottom(channelId: number): number | undefined {
  return leftAtBottom.get(channelId);
}

export function setChatLeftAtBottom(channelId: number, lastId: number | null): void {
  if (lastId === null) leftAtBottom.delete(channelId);
  else leftAtBottom.set(channelId, lastId);
}

/** Where a channel was left while reading older messages: this message, at this distance (px) from the top of the feed. */
export interface ChatScrollSpot {
  anchorId: number;
  offset: number;
}

/** Channels whose reading position is remembered (most recent first wins; oldest dropped). */
export const SCROLL_SPOT_LIMIT = 20;
const scrollSpots = new Map<number, ChatScrollSpot>();

export function getChatScrollSpot(channelId: number): ChatScrollSpot | undefined {
  return scrollSpots.get(channelId);
}

export function setChatScrollSpot(channelId: number, spot: ChatScrollSpot | null): void {
  scrollSpots.delete(channelId);
  if (!spot) return;
  scrollSpots.set(channelId, spot);
  if (scrollSpots.size > SCROLL_SPOT_LIMIT) scrollSpots.delete(scrollSpots.keys().next().value as number);
}

/** Forgets drafts and remembered positions (logout). */
export function clearChatDrafts(): void {
  drafts.clear();
  leftAtBottom.clear();
  scrollSpots.clear();
}

/** Random id accepted by the server as `clientId` (crypto.randomUUID is missing on plain http). */
export function newClientId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** After `sent` was confirmed, drops it from the box but keeps anything typed meanwhile. */
export function textAfterSend(current: string, sent: string): string {
  const trimmed = current.trim();
  if (trimmed === sent) return '';
  if (trimmed.startsWith(sent)) return trimmed.slice(sent.length).trimStart();
  return current;
}
