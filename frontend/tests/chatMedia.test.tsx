import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';
import { api } from '../src/api/client.js';
import { CHAT_SCALE_STORAGE_KEY } from '../src/utils/chatScale.js';
import { resetChatFileCachesForTests } from '../src/components/ChatFileCard.js';

const channel = { id: 1, name: 'general', type: 'text' as const };
const msg = (over: Record<string, unknown> = {}) => ({
  id: 1, channelId: 1, userId: 7, username: 'ana', content: 'hola', createdAt: Date.now(), ...over,
});

function renderChat(props: Partial<Parameters<typeof TextChat>[0]> = {}) {
  return render(
    <TextChat channel={channel} messages={[]} onlineUsers={[]} wsConnected onSendMessage={vi.fn()} {...props} />,
  );
}

const dragEvent = (files: File[]) => ({ dataTransfer: { types: ['Files'], files, dropEffect: '' } });

describe('Drag and drop', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows a drop zone while dragging files and stages several dropped files', async () => {
    const upload = vi.spyOn(api, 'uploadChatFile').mockResolvedValue({ url: '/api/files/aaaa1111', name: 'x', size: 1, folder: 'general' });
    const onSend = vi.fn();
    const { container } = renderChat({ onSendMessage: onSend });
    const layout = container.querySelector('.chat-layout')!;
    const files = [new File(['a'], 'a.zip'), new File(['b'], 'b.mp4', { type: 'video/mp4' })];

    fireEvent.dragEnter(layout, dragEvent(files));
    expect(screen.getByText(/suelta para adjuntar/i)).toBeInTheDocument();
    fireEvent.drop(layout, dragEvent(files));
    expect(screen.queryByText(/suelta para adjuntar/i)).not.toBeInTheDocument();
    expect(await screen.findByText('a.zip')).toBeInTheDocument();
    expect(await screen.findByText('b.mp4')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /enviar mensaje/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(upload).toHaveBeenCalledWith(files[0], { channelId: 1 });
    expect(upload).toHaveBeenCalledWith(files[1], { channelId: 1 });
  });

  it('ignores drags that carry no files and drops while disconnected', () => {
    const { container } = renderChat({ wsConnected: false });
    const layout = container.querySelector('.chat-layout')!;
    fireEvent.dragEnter(layout, { dataTransfer: { types: ['text/plain'] } });
    expect(screen.queryByText(/suelta para adjuntar/i)).not.toBeInTheDocument();
    fireEvent.dragEnter(layout, dragEvent([]));
    expect(screen.getByText(/no se puede adjuntar/i)).toBeInTheDocument();
    fireEvent.drop(layout, dragEvent([new File(['a'], 'a.zip')]));
    expect(screen.queryByText('a.zip')).not.toBeInTheDocument();
  });
});

const openMenu = (row = 0) =>
  fireEvent.click(screen.getAllByRole('button', { name: 'Más acciones' })[row]!);
const menuLabels = () => screen.getAllByRole('menuitem').map((i) => i.textContent);

describe('Deleting messages', () => {
  it('offers delete to the author and admins only, with confirmation', () => {
    const onDelete = vi.fn();
    const messages = [msg({ id: 1, userId: 7, content: 'mio' }), msg({ id: 2, userId: 9, content: 'ajeno' })];
    const { unmount } = renderChat({ messages, currentUserId: 7, onDeleteMessage: onDelete });
    openMenu(0);
    expect(menuLabels()).toContain('Eliminar mensaje');
    fireEvent.mouseDown(document.body); // click outside closes
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    openMenu(1);
    expect(menuLabels()).not.toContain('Eliminar mensaje');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    openMenu(0);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Eliminar mensaje' }));
    const dialog = screen.getByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }));
    expect(onDelete).not.toHaveBeenCalled();

    openMenu(0);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Eliminar mensaje' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Borrar' }));
    expect(onDelete).toHaveBeenCalledWith(1);
    unmount();

    renderChat({ messages, currentUserId: 5, isAdmin: true, onDeleteMessage: onDelete });
    openMenu(1);
    expect(menuLabels()).toContain('Eliminar mensaje');
  });
});

describe('Chat size', () => {
  beforeEach(() => window.localStorage.removeItem(CHAT_SCALE_STORAGE_KEY));

  it('steps with the buttons and Ctrl+wheel, persisting the level in localStorage', () => {
    const { container } = renderChat({ messages: [msg()] });
    const layout = container.querySelector('.chat-layout') as HTMLElement;
    expect(layout.style.getPropertyValue('--chat-scale')).toBe('1.25');

    fireEvent.click(screen.getByRole('button', { name: /aumentar tamaño/i }));
    expect(layout.style.getPropertyValue('--chat-scale')).toBe('1.5');
    expect(window.localStorage.getItem(CHAT_SCALE_STORAGE_KEY)).toBe('2');

    fireEvent.wheel(screen.getByRole('log'), { ctrlKey: true, deltaY: 100 });
    expect(layout.style.getPropertyValue('--chat-scale')).toBe('1.25');
    fireEvent.wheel(screen.getByRole('log'), { deltaY: -100 }); // no Ctrl: ignored
    expect(layout.style.getPropertyValue('--chat-scale')).toBe('1.25');
  });

  it('restores the saved level', () => {
    window.localStorage.setItem(CHAT_SCALE_STORAGE_KEY, '3');
    const { container } = renderChat();
    expect((container.querySelector('.chat-layout') as HTMLElement).style.getPropertyValue('--chat-scale')).toBe('1.85');
    expect(screen.getByRole('button', { name: /aumentar tamaño/i })).toBeDisabled();
  });
});

describe('Avatar viewer', () => {
  it('opens the lightbox with the author avatar on click', () => {
    renderChat({ messages: [msg({ avatarUrl: '/api/auth/avatar/7' })] });
    fireEvent.click(screen.getByRole('button', { name: /ver foto de perfil de ana/i }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByAltText('Foto de perfil de ana')).toHaveAttribute('src', '/api/auth/avatar/7');
  });

  it('is not clickable without a picture', () => {
    renderChat({ messages: [msg()] });
    expect(screen.queryByRole('button', { name: /ver foto de perfil/i })).not.toBeInTheDocument();
  });
});

describe('Video attachments', () => {
  beforeEach(() => resetChatFileCachesForTests());
  afterEach(() => vi.restoreAllMocks());

  it('plays stored videos inline with metadata preload and offers an enlarged view', async () => {
    vi.spyOn(api, 'getChatFileMeta').mockResolvedValue({
      id: 'abc12345', name: 'clip.mp4', size: 1_048_576, folder: 'general', createdAt: 1, kind: 'video', mimeType: 'video/mp4',
    });
    const { container } = renderChat({ messages: [msg({ attachmentUrl: '/api/files/abc12345' })] });
    await screen.findByText(/clip\.mp4/);
    const video = container.querySelector('video.chat-video') as HTMLVideoElement;
    expect(video.getAttribute('src')).toContain('/api/files/abc12345/stream');
    expect(video.controls).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');

    fireEvent.click(screen.getByRole('button', { name: /ver vídeo ampliado/i }));
    expect(document.querySelector('video.lightbox-video')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    expect(document.querySelector('video.lightbox-video')).toBeNull();
  });

  it('falls back to the download card when the browser cannot play it', async () => {
    vi.spyOn(api, 'getChatFileMeta').mockResolvedValue({
      id: 'abc12345', name: 'raro.mkv', size: 10, folder: 'general', createdAt: 1, kind: 'video', mimeType: 'video/x-matroska',
    });
    const { container } = renderChat({ messages: [msg({ attachmentUrl: '/api/files/abc12345' })] });
    await screen.findByText(/raro\.mkv/);
    fireEvent.error(container.querySelector('video')!);
    expect(await screen.findByRole('link', { name: /descargar raro\.mkv/i })).toHaveAttribute('href', '/api/files/abc12345');
    expect(container.querySelector('video')).toBeNull();
  });
});
