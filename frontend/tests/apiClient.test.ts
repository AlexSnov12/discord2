import { describe, it, expect, vi, beforeEach } from 'vitest';
import { api, ApiError, buildWebSocketUrl } from '../src/api/client.js';

describe('api client', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('sends credentials and normalizes direct or wrapped user payloads on register/login', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ user: { id: 1, username: 'alex', role: 'admin' } }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const registered = await api.register({
      username: 'alex',
      password: 'secret',
      inviteCode: 'FRIENDS2026',
    });

    expect(registered).toEqual({ id: 1, username: 'alex', role: 'admin' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/register',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 2, username: 'marta', role: 'member' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const loggedIn = await api.login({ username: 'marta', password: 'secret' });
    expect(loggedIn).toEqual({ id: 2, username: 'marta', role: 'member' });
  });

  it('returns null from me() on 401 and throws ApiError on server failures', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }));
    await expect(api.me()).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Invalid credentials' }), { status: 401 }));
    await expect(api.login({ username: 'bad', password: 'wrong' })).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      message: 'Invalid credentials',
    });

    fetchMock.mockResolvedValueOnce(new Response('DB down', { status: 500, statusText: 'Internal Server Error' }));
    await expect(api.me()).rejects.toBeInstanceOf(ApiError);
  });

  it('normalizes channels and snake_case or camelCase messages', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          channels: [
            { id: 1, name: 'general', type: 'text' },
            { id: 2, name: 'Sala Principal', type: 'voice' },
            { id: 3, name: 'adultos', type: 'text', nsfw: true },
          ],
        }),
        { status: 200 },
      ),
    );

    const channels = await api.listChannels();
    // Servers before 2.8 send no flag: the channel is not NSFW.
    expect(channels).toEqual([
      { id: 1, name: 'general', type: 'text', nsfw: false },
      { id: 2, name: 'Sala Principal', type: 'voice', nsfw: false },
      { id: 3, name: 'adultos', type: 'text', nsfw: true },
    ]);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            id: 10,
            channel_id: 1,
            user_id: 3,
            username: 'carlos',
            content: 'hola',
            created_at: 1733350000000,
          },
        ]),
        { status: 200 },
      ),
    );

    const messages = await api.getChannelMessages(1);
    expect(messages).toEqual([
      {
        id: 10,
        channelId: 1,
        userId: 3,
        username: 'carlos',
        content: 'hola',
        createdAt: 1733350000000,
      },
    ]);
  });

  it('fetches LiveKit token and Neko config with safe defaults', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ token: 'jwt-lk-token', url: null }), { status: 200 }),
    );
    await expect(api.getLiveKitToken(2)).resolves.toEqual({ token: 'jwt-lk-token', url: undefined });
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/media/livekit-token',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ channelId: 2 }),
      }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ path: '/neko/', displayName: 'alex' }), { status: 200 }),
    );
    await expect(api.getNekoConfig()).resolves.toEqual({
      url: '/neko/',
      displayName: 'alex',
      isAdmin: false,
      password: undefined,
      adminPassword: undefined,
    });
  });

  it('builds WebSocket URL matching page protocol and host', () => {
    expect(buildWebSocketUrl({ protocol: 'https:', host: 'friends.duckdns.org:41234' })).toBe(
      'wss://friends.duckdns.org:41234/ws',
    );
    expect(buildWebSocketUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/ws',
    );
  });
});
