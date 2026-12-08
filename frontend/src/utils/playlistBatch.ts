/**
 * Largest WebSocket frame the backend accepts (`MAX_PAYLOAD_BYTES` in backend/src/ws/roomHub.ts is
 * 256 KB) minus a safety margin. A bigger frame makes the server close the socket (code 1009), which
 * the user sees as "desconectado" and nothing gets added.
 */
export const WS_MAX_FRAME_BYTES = 240 * 1024;

export type BatchItem = { url: string; title?: string };

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

/**
 * Splits the tracks of a `playlist:addMany` into as few messages as possible, each under
 * `maxBytes` once serialized. A normal import (≤ 200 tracks) fits in one message — one transaction
 * and one broadcast on the server; only pathological inputs (huge URLs/titles) are split.
 */
export function chunkPlaylistItems(items: BatchItem[], maxBytes = WS_MAX_FRAME_BYTES): BatchItem[][] {
  // Envelope of the message without items, e.g. {"type":"playlist:addMany","items":[],"play":false}
  const envelope = byteLength({ type: 'playlist:addMany', items: [], play: false });
  const chunks: BatchItem[][] = [];
  let current: BatchItem[] = [];
  let size = envelope;
  for (const item of items) {
    const itemBytes = byteLength(item) + 1; // + comma
    if (current.length > 0 && size + itemBytes > maxBytes) {
      chunks.push(current);
      current = [];
      size = envelope;
    }
    current.push(item);
    size += itemBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
