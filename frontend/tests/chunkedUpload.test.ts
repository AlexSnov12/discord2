import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, CHUNKED_UPLOAD_FROM_BYTES } from '../src/api/client.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('chat file upload in parts (CDN limit per request)', () => {
  it('sends small files in one request, as always', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ url: '/api/files/a', name: 'a', size: 1, folder: 'general' }, 201));
    await api.uploadChatFile(new File(['x'], 'a.txt'), { channelId: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/files?name=a.txt&channelId=3');
  });

  it('sends big files in ordered parts and completes them', async () => {
    const size = CHUNKED_UPLOAD_FROM_BYTES + 10;
    const file = new File([new Uint8Array(size)], 'peli.mp4', { type: 'video/mp4' });
    let received = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/files/uploads?')) return json({ uploadId: 'u1', chunkBytes: CHUNKED_UPLOAD_FROM_BYTES }, 201);
      if (url.startsWith('/api/files/uploads/u1?offset=')) {
        expect(Number(new URL(url, 'https://x').searchParams.get('offset'))).toBe(received);
        received += (init!.body as Blob).size;
        return json({ received });
      }
      if (url === '/api/files/uploads/u1/complete') return json({ url: '/api/files/u1', name: 'peli.mp4', size, folder: 'general' }, 201);
      throw new Error(`unexpected ${url}`);
    });
    const stored = await api.uploadChatFile(file, { folder: 'pelis' });
    expect(stored.size).toBe(size);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toBe(`/api/files/uploads?name=peli.mp4&folder=pelis&size=${size}`);
    expect(urls.filter((u) => u.includes('offset='))).toHaveLength(2);
    expect(new Headers(fetchMock.mock.calls[0]![1]!.headers).get('x-upload-type')).toBe('video/mp4');
  });

  it('falls back to one request on an older server without part uploads', async () => {
    const file = new File([new Uint8Array(CHUNKED_UPLOAD_FROM_BYTES + 1)], 'big.bin');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json({ error: 'Not Found' }, 404))
      .mockResolvedValueOnce(json({ url: '/api/files/b', name: 'big.bin', size: 1, folder: 'general' }, 201));
    await api.uploadChatFile(file);
    expect(String(fetchMock.mock.calls[1]![0])).toBe('/api/files?name=big.bin');
  });

  it('cancels the upload on the server when a part fails', async () => {
    const file = new File([new Uint8Array(CHUNKED_UPLOAD_FROM_BYTES + 1)], 'big.bin');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/files/uploads?')) return json({ uploadId: 'u2', chunkBytes: CHUNKED_UPLOAD_FROM_BYTES }, 201);
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return json({ error: 'Request Entity Too Large' }, 413);
    });
    await expect(api.uploadChatFile(file)).rejects.toMatchObject({ status: 413 });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(true));
  });
});
