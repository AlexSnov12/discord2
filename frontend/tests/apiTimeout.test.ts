import { describe, it, expect, vi, afterEach } from 'vitest';
import { api, ApiError, REQUEST_TIMEOUT_MS, SLOW_REQUEST_TIMEOUT_MS } from '../src/api/client.js';

/** A fetch that never answers, but rejects like the real one when its signal aborts. */
function hangingFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('api request timeout', () => {
  it('gives up on a request that hangs and says so', async () => {
    vi.useFakeTimers();
    hangingFetch();
    const pending = api.listChannels();
    const check = expect(pending).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    await check;
    await expect(pending).rejects.toBeInstanceOf(ApiError);
  });

  it('gives server-heavy requests (yt-dlp, Spotify) a longer deadline', async () => {
    vi.useFakeTimers();
    hangingFetch();
    let settled = false;
    const pending = api.getPlaylistPreview('https://youtube.com/playlist?list=x').finally(() => (settled = true));
    pending.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(SLOW_REQUEST_TIMEOUT_MS);
    await expect(pending).rejects.toMatchObject({ status: 408 });
  });

  it('never cuts an upload short', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    let settled = false;
    void api.uploadChatFile(new File(['x'], 'x.zip'), { channelId: 1 }).catch(() => undefined).finally(() => (settled = true));
    await vi.advanceTimersByTimeAsync(SLOW_REQUEST_TIMEOUT_MS * 2);
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a request that answers in time is unaffected', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    await expect(api.listChannels()).resolves.toEqual([]);
  });
});
