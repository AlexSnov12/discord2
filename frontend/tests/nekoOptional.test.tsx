import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App.js';
import { api } from '../src/api/client.js';
import { ChannelSidebar } from '../src/components/ChannelSidebar.js';
import type { Channel, User } from '../src/types/discord.js';

const user: User = { id: 1, username: 'alex', role: 'member' };
const general: Channel = { id: 1, name: 'general', type: 'text', nsfw: false };

class MockWebSocket {
  static OPEN = 1;
  static sockets: MockWebSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason?: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    MockWebSocket.sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  emit(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseSidebarProps = {
  user,
  channels: [general],
  activeChannelId: 1,
  activeVoiceChannelId: null,
  activeView: 'chat' as const,
  wsStatus: 'connected' as const,
  playlistPlaying: false,
  playlistCount: 0,
  onSelectTextChannel: vi.fn(),
  onJoinVoiceChannel: vi.fn(),
  onSelectView: vi.fn(),
  onCreateChannel: vi.fn(),
  onDeleteChannel: vi.fn(),
  onLogout: vi.fn(),
};

describe('Neko opcional en el frontend (NEKO_ENABLED)', () => {
  it('ChannelSidebar muestra el botón de Neko por defecto y lo oculta cuando nekoEnabled es false', () => {
    const { rerender } = render(<ChannelSidebar {...baseSidebarProps} />);
    expect(screen.getByRole('button', { name: /navegador \(neko\)/i })).toBeInTheDocument();

    rerender(<ChannelSidebar {...baseSidebarProps} nekoEnabled={false} />);
    expect(screen.queryByRole('button', { name: /navegador \(neko\)/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /playlist/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /pizarrón/i })).toBeInTheDocument();
  });

  it('api.getNekoConfig conserva el indicador enabled cuando el backend lo envía', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ enabled: false, path: '/neko/', displayName: 'alex' }), { status: 200 }),
    );
    await expect(api.getNekoConfig()).resolves.toMatchObject({
      enabled: false,
      url: '/neko/',
      displayName: 'alex',
    });
  });

  it('App oculta el botón y cierra el panel de Neko cuando hello trae nekoEnabled: false', async () => {
    MockWebSocket.sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.spyOn(api, 'me').mockResolvedValue(user);
    vi.spyOn(api, 'listChannels').mockResolvedValue([general]);
    vi.spyOn(api, 'getReadStates').mockResolvedValue([]);
    vi.spyOn(api, 'getNsfwAcks').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([]);
    vi.spyOn(api, 'listStickers').mockResolvedValue([]);
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);
    vi.spyOn(api, 'getNekoConfig').mockResolvedValue({ url: '/neko/', displayName: 'alex' });

    render(<App />);
    const nekoBtn = await screen.findByRole('button', { name: /navegador \(neko\)/i });
    fireEvent.click(nekoBtn);
    expect(await screen.findByTitle(/navegador compartido neko/i)).toBeInTheDocument();

    const ws = MockWebSocket.sockets[MockWebSocket.sockets.length - 1]!;
    ws.emit({ type: 'hello', user, nekoEnabled: false });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /navegador \(neko\)/i })).not.toBeInTheDocument();
      expect(screen.queryByTitle(/navegador compartido neko/i)).not.toBeInTheDocument();
    });
  });
});
