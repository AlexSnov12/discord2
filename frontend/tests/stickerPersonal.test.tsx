import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { StickerPicker } from '../src/components/StickerPicker.js';
import { TextChat } from '../src/components/TextChat.js';
import { drawFitted, DEFAULT_FIT } from '../src/utils/stickerImage.js';
import { resetStickerFavorites } from '../src/utils/stickerFavorites.js';
import * as stickerImage from '../src/utils/stickerImage.js';

const user = { id: 1, username: 'ana', role: 'member' as const };

/** Minimal animated WebP header (VP8X with the animation flag) of the given canvas size. */
function animatedWebp(width: number, height: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(40));
  const put = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  put(0, 'RIFF');
  put(8, 'WEBP');
  put(12, 'VP8X');
  b[20] = 0x02;
  const u24 = (at: number, v: number) => {
    b[at] = v & 0xff;
    b[at + 1] = (v >> 8) & 0xff;
    b[at + 2] = (v >> 16) & 0xff;
  };
  u24(24, width - 1);
  u24(27, height - 1);
  return b;
}

describe('fit math', () => {
  const calls: number[][] = [];
  const ctx = { clearRect: vi.fn(), drawImage: (_s: unknown, ...a: number[]) => calls.push(a) } as unknown as CanvasRenderingContext2D;
  beforeEach(() => (calls.length = 0));

  it('cover fills the square for a wide image; contain letterboxes it', () => {
    drawFitted(ctx, {} as CanvasImageSource, 200, 100, 100, DEFAULT_FIT);
    expect(calls[0]).toEqual([-50, 0, 200, 100]); // scaled to height, centered horizontally
    drawFitted(ctx, {} as CanvasImageSource, 200, 100, 100, { ...DEFAULT_FIT, mode: 'contain' });
    expect(calls[1]).toEqual([0, 25, 100, 50]);
    drawFitted(ctx, {} as CanvasImageSource, 200, 100, 100, { ...DEFAULT_FIT, offsetX: 1 });
    expect(calls[2]![0]).toBe(-100); // panned to the right edge
  });
});

describe('Mis stickers tab', () => {
  beforeEach(() => {
    resetStickerFavorites();
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    vi.spyOn(api, 'listStickers').mockResolvedValue([
      { id: 'p1', name: 'Gatos', author: null, userId: 2, username: 'bea', createdAt: 1, stickers: [{ id: 'g1', animated: false, hasSound: false, soundMs: null }] },
    ]);
  });
  afterEach(() => vi.restoreAllMocks());

  const open = async () => {
    render(<StickerPicker user={user} onPick={vi.fn()} onClose={() => {}} />);
    await screen.findByRole('tab', { name: 'Mis stickers' });
  };

  it('is placed after Todos and Favoritos', async () => {
    await open();
    const names = screen.getAllByRole('tab').map((t) => t.getAttribute('aria-label'));
    expect(names.slice(0, 3)).toEqual(['Todos', 'Favoritos', 'Mis stickers']);
  });

  it('shows only my stickers, with an explanatory empty state', async () => {
    vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);
    await open();
    fireEvent.click(screen.getByRole('tab', { name: 'Mis stickers' }));
    expect(await screen.findByText(/Aún no has creado stickers/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Crear sticker/ })).toBeTruthy();
  });

  it('creates a sticker with image and sound, rolling back if the sound fails', async () => {
    vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);
    vi.spyOn(stickerImage, 'loadImageFile').mockResolvedValue({ img: {} as HTMLImageElement, url: 'blob:x', width: 100, height: 100 });
    vi.spyOn(stickerImage, 'renderStickerBlob').mockResolvedValue(new Blob(['x'], { type: 'image/webp' }));
    URL.revokeObjectURL = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:snd');
    const create = vi.spyOn(api, 'createPersonalSticker').mockResolvedValue({ id: 'new1', name: 'Hola', animated: false, hasSound: false, soundMs: null });
    const putSound = vi.spyOn(api, 'putStickerSound').mockRejectedValueOnce(new Error('El sonido es largo')).mockResolvedValueOnce({ soundMs: 900 });
    const del = vi.spyOn(api, 'deleteSticker').mockResolvedValue();
    // jsdom has no media decoding: simulate the metadata probe
    vi.stubGlobal('Audio', class { preload = ''; duration = 2; onloadedmetadata: (() => void) | null = null; onerror: (() => void) | null = null; set src(_v: string) { queueMicrotask(() => this.onloadedmetadata?.()); } });

    await open();
    fireEvent.click(screen.getByRole('tab', { name: 'Mis stickers' }));
    fireEvent.click(await screen.findByRole('button', { name: /Crear sticker/ }));
    const inputs = document.querySelectorAll<HTMLInputElement>('.sticker-creator input[type=file]');
    fireEvent.change(inputs[0]!, { target: { files: [new File(['i'], 'foto.png', { type: 'image/png' })] } });
    await screen.findByLabelText('Vista previa');
    fireEvent.change(screen.getByLabelText('Nombre del sticker'), { target: { value: 'Hola' } });
    fireEvent.change(inputs[1]!, { target: { files: [new File(['a'], 'v.mp3', { type: 'audio/mpeg' })] } });
    await screen.findByLabelText('Vista previa del sonido');

    fireEvent.click(screen.getByRole('button', { name: 'Guardar sticker' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('El sonido es largo');
    expect(create).toHaveBeenCalledWith(expect.any(Blob), 'Hola');
    expect(del).toHaveBeenCalledWith('new1'); // no half-made sticker left behind

    fireEvent.click(screen.getByRole('button', { name: 'Guardar sticker' }));
    await waitFor(() => expect(putSound).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('sticker-grid-mine').querySelectorAll('button.sticker-cell')).toHaveLength(1));
    vi.unstubAllGlobals();
  });

  it('uploads an animated WebP untouched (no canvas re-encode) and refuses one larger than 512x512', async () => {
    vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);
    const renderBlob = vi.spyOn(stickerImage, 'renderStickerBlob');
    const create = vi.spyOn(api, 'createPersonalSticker').mockResolvedValue({ id: 'a1', name: 'baile', animated: true, hasSound: false, soundMs: null });
    URL.revokeObjectURL = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:anim');
    const anim = new File([animatedWebp(512, 512)], 'baile.webp', { type: 'image/webp' });
    const huge = new File([animatedWebp(600, 600)], 'grande.webp', { type: 'image/webp' });

    await open();
    fireEvent.click(screen.getByRole('tab', { name: 'Mis stickers' }));
    fireEvent.click(await screen.findByRole('button', { name: /Crear sticker/ }));
    const img = document.querySelectorAll<HTMLInputElement>('.sticker-creator input[type=file]')[0]!;
    fireEvent.change(img, { target: { files: [huge] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('512×512');

    fireEvent.change(img, { target: { files: [anim] } });
    expect(await screen.findByAltText('Vista previa')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Recortar' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Guardar sticker' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(anim, 'baile'));
    expect(renderBlob).not.toHaveBeenCalled();
  });

  it('detects animated WebP headers', () => {
    expect(stickerImage.animatedWebpSize(animatedWebp(320, 240))).toEqual({ width: 320, height: 240 });
    const still = animatedWebp(8, 8);
    still[20] = 0;
    expect(stickerImage.animatedWebpSize(still)).toBeNull();
    expect(stickerImage.animatedWebpSize(new Uint8Array(10))).toBeNull();
  });

  it('rejects oversized or wrong-type sounds before uploading', async () => {
    vi.spyOn(api, 'listMyStickers').mockResolvedValue([]);
    await open();
    fireEvent.click(screen.getByRole('tab', { name: 'Mis stickers' }));
    fireEvent.click(await screen.findByRole('button', { name: /Crear sticker/ }));
    const snd = document.querySelectorAll<HTMLInputElement>('.sticker-creator input[type=file]')[1]!;
    fireEvent.change(snd, { target: { files: [new File([new Uint8Array(400 * 1024)], 'big.mp3')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('300 KB');
    fireEvent.change(snd, { target: { files: [new File(['x'], 'evil.exe')] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('mp3, ogg'));
  });

  it('lets the owner rename and delete from edit mode', async () => {
    const list = vi.spyOn(api, 'listMyStickers').mockResolvedValue([{ id: 'm1', name: 'Viejo', animated: false, hasSound: false, soundMs: null }]);
    const rename = vi.spyOn(api, 'renameSticker').mockResolvedValue();
    const del = vi.spyOn(api, 'deleteSticker').mockResolvedValue();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await open();
    fireEvent.click(screen.getByRole('tab', { name: 'Mis stickers' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Editar mis stickers' }));
    fireEvent.click(screen.getByTestId('sticker-grid-mine').querySelector('button.sticker-cell')!);
    fireEvent.change(screen.getByLabelText('Nombre'), { target: { value: 'Nuevo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Renombrar' }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith('m1', 'Nuevo'));
    list.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: /Borrar/ }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('m1'));
  });
});

describe('chat sticker star', () => {
  beforeEach(() => resetStickerFavorites());
  afterEach(() => vi.restoreAllMocks());

  const renderChat = () =>
    render(
      <TextChat
        channel={{ id: 1, name: 'general', type: 'text' }}
        messages={[
          { id: 1, channelId: 1, userId: 2, username: 'bea', content: '', attachmentUrl: '/api/stickers/abcd1234-aa/image', createdAt: 1 },
          { id: 2, channelId: 1, userId: 2, username: 'bea', content: '', attachmentUrl: '/api/stickers/ffff0000-bb/image', createdAt: 2 },
        ]}
        onSendMessage={vi.fn()}
        onlineUsers={[]}
        wsConnected
      />,
    );

  it('toggles the favorite of any sticker sent in chat', async () => {
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['ffff0000-bb'], stickers: [] });
    const set = vi.spyOn(api, 'setStickerFavorite').mockResolvedValue();
    renderChat();
    const add = await screen.findByRole('button', { name: 'Añadir a mis favoritos' });
    expect(screen.getByRole('button', { name: 'Quitar de mis favoritos' }).getAttribute('aria-pressed')).toBe('true');
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['ffff0000-bb', 'abcd1234-aa'], stickers: [] }); // what the server will say
    fireEvent.click(add);
    expect(set).toHaveBeenCalledWith('abcd1234-aa', true);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Quitar de mis favoritos' })).toHaveLength(2));
    const stars = screen.getAllByRole('button', { name: 'Quitar de mis favoritos' });
    expect(stars).toHaveLength(2);
    fireEvent.click(stars[stars.length - 1]!);
    expect(set).toHaveBeenLastCalledWith('ffff0000-bb', false);
  });

  it('shows a discreet marker when the sticker no longer exists', async () => {
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    renderChat();
    fireEvent.error(document.querySelector('img.chat-sticker')!);
    expect(await screen.findByText('Sticker no disponible')).toBeTruthy();
  });
});
