import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { StickerStudio } from '../src/components/StickerStudio.js';
import { StickerPicker, resetStickerPacksCache } from '../src/components/StickerPicker.js';
import { ChannelSidebar } from '../src/components/ChannelSidebar.js';
import { resetStickerFavorites } from '../src/utils/stickerFavorites.js';
import type { StickerCollection, StickerGalleryAuthor } from '../src/types/discord.js';

const ana = { id: 1, username: 'ana', role: 'member' as const };
const st = (id: string, name: string) => ({ id, name, animated: false, hasSound: false, soundMs: null });

const GALLERY: StickerGalleryAuthor[] = [
  { userId: 1, username: 'ana', stickers: [st('a1', 'Hola'), st('a2', 'Adiós')] },
  { userId: 2, username: 'bea', stickers: [st('b1', 'Gato')] },
];
const COLLECTION: StickerCollection = {
  id: 'c1', name: 'Gatitos', userId: 2, username: 'bea', coverId: 'b1', createdAt: 1, inBar: false, stickers: [st('b1', 'Gato')],
};

/** Minimal animated WebP header (VP8X with the animation flag) of the given canvas size. */
function animatedWebp(size: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(40));
  const put = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  put(0, 'RIFF');
  put(8, 'WEBP');
  put(12, 'VP8X');
  b[20] = 0x02;
  for (const at of [24, 27]) {
    b[at] = (size - 1) & 0xff;
    b[at + 1] = ((size - 1) >> 8) & 0xff;
  }
  return b;
}

describe('Creación de stickers (actividad)', () => {
  beforeEach(() => {
    resetStickerFavorites();
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    vi.spyOn(api, 'listStickerGallery').mockResolvedValue(GALLERY);
    vi.spyOn(api, 'listStickerCollections').mockResolvedValue([COLLECTION]);
    vi.spyOn(api, 'listStickers').mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());

  const openTab = async (name: 'Crear' | 'Galería' | 'Packs') => {
    render(<StickerStudio user={ana} />);
    fireEvent.click(screen.getByRole('tab', { name }));
  };

  it('is listed among the shared activities', () => {
    const onSelectView = vi.fn();
    render(
      <ChannelSidebar
        {...({
          channels: [], activeChannelId: null, activeVoiceChannelId: null, activeView: 'chat', onSelectView,
          onSelectChannel: vi.fn(), onJoinVoice: vi.fn(), user: ana, onlineUsers: [], wsStatus: 'open',
        } as unknown as Parameters<typeof ChannelSidebar>[0])}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Creación de stickers/ }));
    expect(onSelectView).toHaveBeenCalledWith('stickers');
  });

  it('groups the gallery by author and stars anyone\'s sticker', async () => {
    const fav = vi.spyOn(api, 'setStickerFavorite').mockResolvedValue();
    await openTab('Galería');
    const bea = await screen.findByRole('region', { name: 'Stickers de bea' });
    expect(screen.getByRole('region', { name: 'Stickers de ana' })).toBeTruthy();
    fireEvent.click(within(bea).getByRole('button', { name: 'Añadir a favoritos' }));
    await waitFor(() => expect(fav).toHaveBeenCalledWith('b1', true));
  });

  it('searches by author or name', async () => {
    await openTab('Galería');
    await screen.findByRole('region', { name: 'Stickers de bea' });
    fireEvent.change(screen.getByLabelText('Buscar stickers por nombre o autor'), { target: { value: 'gáto' } });
    expect(screen.queryByRole('region', { name: 'Stickers de ana' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Stickers de bea' })).toBeTruthy();
  });

  it('lets the author delete a sticker with the new warning, but not someone else\'s', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const del = vi.spyOn(api, 'deleteSticker').mockResolvedValue();
    await openTab('Galería');
    fireEvent.click(await screen.findByRole('button', { name: 'Sticker Gato' }));
    expect(screen.queryByRole('button', { name: /Borrar/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sticker Hola' }));
    fireEvent.click(screen.getByRole('button', { name: /Borrar/ }));
    expect(confirm).toHaveBeenCalledWith(
      '¿Borrar «Hola»? Se quitará de la galería y de los packs; quien lo tenga en favoritos lo conservará.',
    );
    await waitFor(() => expect(del).toHaveBeenCalledWith('a1'));
  });

  it('adds anyone\'s pack to my bar and back', async () => {
    const bar = vi.spyOn(api, 'setStickerCollectionInBar').mockResolvedValue();
    await openTab('Packs');
    const toggle = await screen.findByRole('switch', { name: 'Pack Gatitos en mi barra' });
    fireEvent.click(toggle);
    await waitFor(() => expect(bar).toHaveBeenCalledWith('c1', true));
    expect((toggle as HTMLInputElement).checked).toBe(true);
    // only its author (or an admin) may edit it
    expect(screen.queryByRole('button', { name: 'Editar el pack Gatitos' })).toBeNull();
  });

  it('makes a pack: name, stickers from any source, cover', async () => {
    const create = vi.spyOn(api, 'createStickerCollection').mockResolvedValue({ ...COLLECTION, id: 'c2' });
    await openTab('Packs');
    fireEvent.click(await screen.findByRole('button', { name: /Nuevo pack/ }));
    const save = screen.getByRole('button', { name: 'Crear pack' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Nombre del pack'), { target: { value: 'Mezcla' } });
    fireEvent.click(screen.getByRole('button', { name: 'Añadir Adiós' })); // from "Míos"
    fireEvent.click(screen.getByRole('button', { name: /^Galería/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Añadir Gato' }));
    const chosen = screen.getByRole('list', { name: 'Stickers del pack' });
    fireEvent.click(within(chosen).getAllByRole('button', { name: 'Usar como portada' })[1]!);
    fireEvent.click(save);
    await waitFor(() => expect(create).toHaveBeenCalledWith({ name: 'Mezcla', stickerIds: ['a2', 'b1'], coverId: 'b1' }));
  });

  it('creates a sticker in steps, then offers to put it in a new pack', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:anim');
    URL.revokeObjectURL = vi.fn();
    const created = { id: 'n1', name: 'baile', animated: true, hasSound: false, soundMs: null };
    vi.spyOn(api, 'createPersonalSticker').mockResolvedValue(created);
    await openTab('Crear');
    expect(screen.getByText(/lo verá todo el servidor|verá todo el servidor/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Elegir imagen'), {
      target: { files: [new File([animatedWebp(512)], 'baile.webp', { type: 'image/webp' })] },
    });
    await screen.findByText(/se guarda tal cual/);
    fireEvent.click(screen.getByRole('button', { name: /Guardar sticker/ }));
    expect(await screen.findByText('Sticker creado')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Añadir a un pack…' }));
    const chosen = await screen.findByRole('list', { name: 'Stickers del pack' });
    expect(within(chosen).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('Portada')).toBeTruthy();
  });
});

describe('Sticker bar: created packs', () => {
  beforeEach(() => {
    resetStickerFavorites();
    resetStickerPacksCache();
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: [], stickers: [] });
    vi.spyOn(api, 'listStickers').mockResolvedValue([]);
    vi.spyOn(api, 'listStickerCollections').mockResolvedValue([{ ...COLLECTION, inBar: true }]);
  });
  afterEach(() => vi.restoreAllMocks());

  it('shows a tab per pack in my bar, with its stickers', async () => {
    const onPick = vi.fn();
    render(<StickerPicker user={ana} onPick={onPick} onClose={() => {}} layout="bar" />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Pack Gatitos' }));
    const grid = await screen.findByTestId('sticker-grid-collection');
    fireEvent.click(within(grid).getByRole('button', { name: 'Sticker' }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1' }));
    expect(api.listStickerCollections).toHaveBeenCalledWith(true);
  });
});
