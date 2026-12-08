import { describe, it, expect } from 'vitest';
import { chunkPlaylistItems, WS_MAX_FRAME_BYTES } from '../src/utils/playlistBatch.js';

const bytes = (items: unknown[]) =>
  new TextEncoder().encode(JSON.stringify({ type: 'playlist:addMany', items, play: false })).length;

const longTitle = 'Canción larguísima con acentos ñ — 日本語のタイトル '.repeat(4).slice(0, 200);

describe('chunkPlaylistItems', () => {
  it('keeps a full 200-track import in a single message (one transaction, one broadcast)', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      url: `https://www.youtube.com/watch?v=${String(i).padStart(11, 'x')}`,
      title: `${i} · ${longTitle}`,
    }));
    // Larger than the old 16 KB server limit that used to drop the connection.
    expect(bytes(items)).toBeGreaterThan(16 * 1024);
    const chunks = chunkPlaylistItems(items);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual(items);
  });

  it('splits oversized batches so no message exceeds the frame limit, preserving order', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({
      url: `https://example.com/${'a'.repeat(1900)}/${i}`,
      title: longTitle,
    }));
    const limit = 20 * 1024;
    const chunks = chunkPlaylistItems(items, limit);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(bytes(c)).toBeLessThanOrEqual(limit);
    expect(chunks.flat()).toEqual(items);
  });

  it('returns no chunks for an empty list and uses a limit under the server 256 KB', () => {
    expect(chunkPlaylistItems([])).toEqual([]);
    expect(WS_MAX_FRAME_BYTES).toBeLessThan(256 * 1024);
  });
});
