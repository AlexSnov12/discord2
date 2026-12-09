import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TextChat } from '../src/components/TextChat.js';
import { api } from '../src/api/client.js';

const channel = { id: 1, name: 'general', type: 'text' as const };

function renderChat(attachmentUrl: string, onSend = vi.fn()) {
  return render(
    <TextChat
      channel={channel}
      messages={[{ id: 1, channelId: 1, userId: 1, username: 'ana', content: '', attachmentUrl, createdAt: Date.now() }]}
      onlineUsers={[]}
      wsConnected
      onSendMessage={onSend}
    />,
  );
}

describe('Image lightbox', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 4000 });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 3000 });
  });
  afterEach(() => vi.restoreAllMocks());

  const open = () => {
    renderChat('/api/uploads/abc12345');
    fireEvent.click(screen.getByRole('button', { name: /ver imagen ampliada/i }));
    const dialog = screen.getByRole('dialog');
    fireEvent.load(dialog.querySelector('img')!);
    return dialog;
  };

  it('opens an accessible dialog instead of a new tab and closes with Escape', () => {
    renderChat('/api/uploads/abc12345');
    expect(document.querySelector('a[target="_blank"].chat-image-wrap')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /ver imagen ampliada/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes when clicking the backdrop but not the image', () => {
    const dialog = open();
    fireEvent.click(dialog.querySelector('img')!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(dialog.querySelector('.lightbox-stage')!);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('zooms with the buttons and wheel, and double click toggles 100%/fit', () => {
    open();
    const zoom = screen.getByTestId('lightbox-zoom');
    const before = parseInt(zoom.textContent!, 10);
    fireEvent.click(screen.getByRole('button', { name: 'Acercar' }));
    expect(parseInt(zoom.textContent!, 10)).toBeGreaterThan(before);
    fireEvent.click(screen.getByRole('button', { name: 'Alejar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Alejar' }));
    expect(parseInt(zoom.textContent!, 10)).toBeLessThanOrEqual(before);
    fireEvent.click(screen.getByRole('button', { name: /ajustar/i }));

    const stage = document.querySelector('.lightbox-stage')!;
    fireEvent.wheel(stage, { deltaY: -100 });
    expect(parseInt(zoom.textContent!, 10)).toBeGreaterThan(before);

    const img = document.querySelector('.lightbox-image')!;
    fireEvent.doubleClick(img);
    expect(zoom.textContent).toBe('100%');
    fireEvent.doubleClick(img);
    expect(zoom.textContent).not.toBe('100%');
  });

  it('supports keyboard zoom and exposes open/download links', () => {
    const dialog = open();
    const zoom = screen.getByTestId('lightbox-zoom');
    fireEvent.keyDown(dialog, { key: '1' });
    expect(zoom.textContent).toBe('100%');
    fireEvent.keyDown(dialog, { key: '-' });
    expect(parseInt(zoom.textContent!, 10)).toBeLessThan(100);
    fireEvent.keyDown(dialog, { key: '0' });
    expect(screen.getByRole('link', { name: 'Abrir original' })).toHaveAttribute('href', '/api/uploads/abc12345');
    expect(screen.getByRole('link', { name: 'Descargar' })).toHaveAttribute('download');
  });
});

describe('Chat file attachments', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders a download card for stored files', async () => {
    vi.spyOn(api, 'getChatFileMeta').mockResolvedValue({
      id: 'abc12345', name: 'informe.pdf', size: 2_621_440, folder: 'general', createdAt: 1,
    });
    renderChat('/api/files/abc12345');
    expect(await screen.findByText('informe.pdf')).toBeInTheDocument();
    expect(screen.getByText(/2\.5 MB/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /descargar informe\.pdf/i })).toHaveAttribute('href', '/api/files/abc12345');
  });

  it('uploads a non-image file into the channel folder (no folder prompt) and sends its url', async () => {
    const upload = vi.spyOn(api, 'uploadChatFile').mockResolvedValue({ url: '/api/files/ffff0000', name: 'a.zip', size: 3, folder: 'general' });
    const onSend = vi.fn();
    const { container } = render(
      <TextChat channel={channel} messages={[]} onlineUsers={[]} wsConnected onSendMessage={onSend} />,
    );
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('');
    const file = new File(['abc'], 'a.zip', { type: 'application/zip' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText('a.zip')).toBeInTheDocument();
    expect(screen.queryByLabelText('Carpeta de destino')).not.toBeInTheDocument();
    expect(screen.queryByText(/se guarda de forma permanente/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /enviar mensaje/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith(1, '', '/api/files/ffff0000', undefined, expect.any(String)));
    expect(upload).toHaveBeenCalledWith(file, { channelId: 1 });
  });
});
