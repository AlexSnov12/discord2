import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextChat } from '../src/components/TextChat.js';
import type { ChatMessage } from '../src/types/discord.js';
import { imageBlobAsPng } from '../src/utils/clipboardMedia.js';

const channel = { id: 1, name: 'memes', type: 'text' as const };
const PIC = '/uploads/foto.webp';
const msg = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 1, channelId: 1, userId: 9, username: 'beto', content: '', createdAt: Date.now(), ...over,
});
const renderChat = (messages: ChatMessage[]) =>
  render(<TextChat channel={channel} messages={messages} onlineUsers={[]} wsConnected currentUserId={7} onSendMessage={vi.fn()} />);
const filesDrag = (files: File[]) => ({ dataTransfer: { types: ['Files'], files, dropEffect: '' } });
const picture = () => screen.getByAltText('Imagen adjunta');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chat media cannot be dragged back into the chat', () => {
  it('pictures and stickers are not draggable', () => {
    renderChat([msg({ attachmentUrl: PIC }), msg({ id: 2, attachmentUrl: '/api/stickers/abc123' })]);
    expect(picture()).toHaveAttribute('draggable', 'false');
    expect(fireEvent.dragStart(picture())).toBe(false); // cancelled
    const sticker = screen.getByAltText('Sticker');
    expect(sticker).toHaveAttribute('draggable', 'false');
    expect(fireEvent.dragStart(sticker)).toBe(false);
  });

  it('ignores a drop that started inside the page, and takes files from outside again afterwards', async () => {
    const { container } = renderChat([msg({ content: 'texto' })]);
    const layout = container.querySelector('.chat-layout')!;
    const file = new File(['a'], 'a.png', { type: 'image/png' });

    // Something dragged from the page itself (the browser may still list it as Files).
    fireEvent.dragStart(screen.getByText('texto'));
    fireEvent.dragEnter(layout, filesDrag([file]));
    expect(screen.queryByText(/suelta para adjuntar/i)).not.toBeInTheDocument();
    fireEvent.drop(layout, filesDrag([file]));
    fireEvent.dragEnd(screen.getByText('texto'));
    expect(screen.queryByText('a.png')).not.toBeInTheDocument();

    // From the desktop: no dragstart in the page.
    fireEvent.dragEnter(layout, filesDrag([file]));
    expect(screen.getByText(/suelta para adjuntar/i)).toBeInTheDocument();
    fireEvent.drop(layout, filesDrag([file]));
    expect(await screen.findByAltText('Vista previa')).toBeInTheDocument();
  });
});

describe('picture context menu', () => {
  let written: Array<Record<string, Promise<Blob>>>;
  let write: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    written = [];
    write = vi.fn(async (items: Array<{ items: Record<string, Promise<Blob>> }>) => {
      written.push(items[0]!.items);
      await items[0]!.items['image/png'];
    });
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly items: Record<string, Promise<Blob>>) {}
      },
    );
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write, writeText: vi.fn() } });
  });

  const openOnPicture = () => {
    renderChat([msg({ attachmentUrl: PIC })]);
    fireEvent.contextMenu(picture());
  };

  it('offers copy, viewer and download on a picture, not on plain text', () => {
    openOnPicture();
    const labels = screen.getAllByRole('menuitem').map((i) => i.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Copiar imagen', 'Abrir en el visor', 'Descargar imagen']));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('a message without a picture keeps its usual menu', () => {
    renderChat([msg({ content: 'hola' })]);
    fireEvent.contextMenu(screen.getByText('hola'));
    expect(screen.queryByRole('menuitem', { name: 'Copiar imagen' })).not.toBeInTheDocument();
    fireEvent.mouseDown(document.body); // a click outside closes it
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('copies the picture as PNG', async () => {
    const png = new Blob(['png'], { type: 'image/png' });
    const fetchMock = vi.fn(async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetchMock);
    openOnPicture();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copiar imagen' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(PIC, { credentials: 'same-origin' });
    expect((await written[0]!['image/png']).type).toBe('image/png');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.queryByText(/no se pudo copiar/i)).not.toBeInTheDocument();
  });

  it('warns when the clipboard refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['x'], { type: 'image/png' }), { headers: { 'content-type': 'image/png' } })));
    write.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    openOnPicture();
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Copiar imagen' }));
    });
    expect(await screen.findByText('No se pudo copiar la imagen.')).toBeInTheDocument();
  });

  it('opens the picture in the viewer', () => {
    openOnPicture();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Abrir en el visor' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('downloads the picture', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.getAttribute('href')).toBe(PIC);
      expect(this.hasAttribute('download')).toBe(true);
    });
    openOnPicture();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Descargar imagen' }));
    expect(click).toHaveBeenCalledTimes(1);
  });
});

describe('imageBlobAsPng', () => {
  it('re-encodes WebP, JPEG or GIF through a canvas', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 4, height: 3, close })));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb, type) {
      expect([this.width, this.height, type]).toEqual([4, 3, 'image/png']);
      cb(new Blob(['png'], { type: 'image/png' }));
    });
    const out = await imageBlobAsPng(new Blob(['webp'], { type: 'image/webp' }));
    expect(out.type).toBe('image/png');
    expect(drawImage).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it('keeps a PNG as it is', async () => {
    const png = new Blob(['p'], { type: 'image/png' });
    expect(await imageBlobAsPng(png)).toBe(png);
  });
});
