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

export function clearChatDrafts(): void {
  drafts.clear();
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
