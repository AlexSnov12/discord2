import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AuthGate } from '../src/components/AuthGate.js';
import { ChannelSidebar } from '../src/components/ChannelSidebar.js';
import { TextChat } from '../src/components/TextChat.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { NekoPanel, scrubNekoFrameUrl } from '../src/components/NekoPanel.js';
import { api } from '../src/api/client.js';

describe('Frontend UI components', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('AuthGate toggles between login and invite-code registration and submits payloads', async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    const onRegister = vi.fn().mockResolvedValue(undefined);

    render(<AuthGate onLogin={onLogin} onRegister={onRegister} error="Credenciales inválidas" loading={false} />);

    expect(screen.getByRole('alert')).toHaveTextContent('Credenciales inválidas');

    fireEvent.change(screen.getByLabelText(/usuario/i), { target: { value: 'alex' } });
    fireEvent.change(screen.getByLabelText(/contraseña/i), { target: { value: 'pass1234' } });
    fireEvent.click(screen.getByRole('button', { name: /entrar/i }));

    await waitFor(() => expect(onLogin).toHaveBeenCalledWith('alex', 'pass1234'));

    fireEvent.click(screen.getByRole('button', { name: /registrarse/i }));
    fireEvent.change(screen.getByLabelText(/código de invitación/i), { target: { value: 'INVITE-99' } });
    fireEvent.click(screen.getByRole('button', { name: /crear cuenta/i }));

    await waitFor(() =>
      expect(onRegister).toHaveBeenCalledWith('alex', 'pass1234', 'INVITE-99'),
    );
  });

  it('ChannelSidebar hides admin channel creation from members and exposes it to admins', () => {
    const channels = [
      { id: 1, name: 'general', type: 'text' as const },
      { id: 2, name: 'Sala Principal', type: 'voice' as const },
    ];
    const commonProps = {
      channels,
      activeChannelId: 1,
      activeVoiceChannelId: null,
      activeView: 'chat' as const,
      wsStatus: 'connected' as const,
      playlistPlaying: false,
      playlistCount: 0,
      onSelectTextChannel: vi.fn(),
      onJoinVoiceChannel: vi.fn(),
      onSelectView: vi.fn(),
      onCreateChannel: vi.fn().mockResolvedValue(undefined),
      onDeleteChannel: vi.fn().mockResolvedValue(undefined),
      onLogout: vi.fn(),
    };

    const { rerender } = render(
      <ChannelSidebar
        {...commonProps}
        user={{ id: 2, username: 'amigo', role: 'member' }}
      />,
    );

    expect(screen.queryByRole('button', { name: /crear canal/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /eliminar canal/i })).not.toBeInTheDocument();

    rerender(
      <ChannelSidebar
        {...commonProps}
        user={{ id: 1, username: 'admin', role: 'admin' }}
      />,
    );

    expect(screen.getByRole('button', { name: /crear canal de texto/i })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /eliminar canal/i })).toHaveLength(2);
  });

  it('TextChat displays messages and submits trimmed new messages', () => {
    const onSend = vi.fn();
    render(
      <TextChat
        channel={{ id: 1, name: 'general', type: 'text' }}
        messages={[
          {
            id: 1,
            channelId: 1,
            userId: 1,
            username: 'alex',
            content: 'Bienvenidos a Discord 2',
            createdAt: '2026-12-04T20:00:00Z',
          },
        ]}
        onlineUsers={[{ userId: 1, username: 'alex' }]}
        wsConnected={true}
        onSendMessage={onSend}
      />,
    );

    expect(screen.getByText('Bienvenidos a Discord 2')).toBeInTheDocument();
    const input = screen.getByPlaceholderText(/enviar mensaje a #general/i);
    fireEvent.change(input, { target: { value: '  hola equipo  ' } });
    fireEvent.submit(input.closest('form')!);

    expect(onSend).toHaveBeenCalledWith(1, 'hola equipo', undefined, undefined, expect.any(String));
  });

  it('TextChat formats numeric epoch timestamps cleanly without Invalid Date', () => {
    render(
      <TextChat
        channel={{ id: 1, name: 'general', type: 'text' }}
        messages={[
          {
            id: 2,
            channelId: 1,
            userId: 1,
            username: 'alex',
            content: 'Mensaje con epoch ms',
            createdAt: 1733350000000,
          },
        ]}
        onlineUsers={[]}
        wsConnected={true}
        onSendMessage={vi.fn()}
      />,
    );

    expect(screen.queryByText(/invalid date/i)).not.toBeInTheDocument();
    expect(screen.getByText('Mensaje con epoch ms')).toBeInTheDocument();
  });

  it('PlaylistPanel adds URLs, sends controls, removes via itemId, and switches to audio-proxy relay', () => {
    const onAdd = vi.fn();
    const onControl = vi.fn();
    const onRemove = vi.fn();

    render(
      <PlaylistPanel
        playlist={{
          queue: [
            {
              id: 42,
              url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              title: 'Track 1',
            },
          ],
          currentIndex: 0,
          isPlaying: false,
          positionSec: 12,
          updatedAtMs: Date.now(),
        }}
        error={null}
        joined
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        onAdd={onAdd}
        onControl={onControl}
        onRemove={onRemove}
        onMove={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/youtube\.com|url/i), {
      target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
    });
    fireEvent.click(screen.getByRole('button', { name: /añadir/i }));
    expect(onAdd).toHaveBeenCalledWith('https://youtu.be/dQw4w9WgXcQ');

    fireEvent.click(screen.getByRole('button', { name: /reproducir/i }));
    expect(onControl).toHaveBeenCalledWith('play', { positionSec: 12 });

    fireEvent.click(screen.getByRole('button', { name: /quitar track 1/i }));
    expect(onRemove).toHaveBeenCalledWith(42);

    fireEvent.click(screen.getByLabelText(/modo solo audio/i));
    const audioEl = document.querySelector('audio');
    expect(audioEl?.getAttribute('src')).toContain('/api/media/audio-proxy?url=');
  });

  it('NekoPanel fetches neko-config and renders the embedded /neko/ iframe', async () => {
    vi.spyOn(api, 'getNekoConfig').mockResolvedValueOnce({
      url: '/neko/',
      displayName: 'alex',
    });

    render(<NekoPanel />);

    await waitFor(() => {
      const iframe = screen.getByTitle(/navegador compartido neko/i);
      expect(iframe).toHaveAttribute('src', '/neko/');
    });
    expect(screen.getByText(/alex/i)).toBeInTheDocument();
  });

  it('NekoPanel logs in with the per-user Neko credentials when the backend provides them', async () => {
    vi.spyOn(api, 'getNekoConfig').mockResolvedValueOnce({
      url: '/neko/',
      displayName: 'alex',
      login: { usr: 'u7', pwd: 'abc123' },
    });

    render(<NekoPanel />);

    await waitFor(() => {
      expect(screen.getByTitle(/navegador compartido neko/i)).toHaveAttribute('src', '/neko/?usr=u7&pwd=abc123');
    });
  });

  it('NekoPanel never puts the password in the new-tab link and asks for a fresh one when opening it', async () => {
    const getConfig = vi
      .spyOn(api, 'getNekoConfig')
      .mockResolvedValueOnce({ url: '/neko/', displayName: 'alex', login: { usr: 'u7', pwd: 'primera' } })
      .mockResolvedValueOnce({ url: '/neko/', displayName: 'alex', login: { usr: 'u7', pwd: 'segunda' } });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    render(<NekoPanel />);
    await waitFor(() => expect(screen.getByTitle(/navegador compartido neko/i)).toHaveAttribute('src', '/neko/?usr=u7&pwd=primera'));

    const link = screen.getByRole('link', { name: /abrir en una pestaña nueva/i });
    expect(link).toHaveAttribute('href', '/neko/');
    fireEvent.click(link);
    await waitFor(() => expect(open).toHaveBeenCalledWith('/neko/?usr=u7&pwd=segunda', '_blank', 'noopener,noreferrer'));
    expect(getConfig).toHaveBeenCalledTimes(2);
    // The iframe keeps its own session: it is not reloaded with the new password.
    expect(screen.getByTitle(/navegador compartido neko/i)).toHaveAttribute('src', '/neko/?usr=u7&pwd=primera');
  });

  it('scrubNekoFrameUrl removes usr/pwd from the frame address and keeps the rest', () => {
    const replaceState = vi.fn();
    const frame = {
      contentWindow: {
        location: { href: 'https://d2.example/neko/?usr=u7&pwd=abc&embed=1#x' },
        history: { state: null, replaceState },
      },
    } as unknown as HTMLIFrameElement;
    scrubNekoFrameUrl(frame);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/neko/?embed=1#x');

    replaceState.mockClear();
    (frame.contentWindow as unknown as { location: { href: string } }).location.href = 'https://d2.example/neko/';
    scrubNekoFrameUrl(frame);
    expect(replaceState).not.toHaveBeenCalled();
    // Cross-origin frames throw on access: ignored.
    expect(() =>
      scrubNekoFrameUrl({ get contentWindow() { throw new DOMException('denied'); } } as unknown as HTMLIFrameElement),
    ).not.toThrow();
  });
});
