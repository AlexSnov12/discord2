import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { StickerPicker, ALL_PAGE_SIZE } from '../src/components/StickerPicker.js';
import { resetStickerFavorites } from '../src/utils/stickerFavorites.js';
import type { StickerPack } from '../src/types/discord.js';

const mkPack = (id: string, name: string, n: number): StickerPack => ({
  id,
  name,
  author: null,
  userId: 1,
  username: 'alex',
  createdAt: 1,
  stickers: Array.from({ length: n }, (_, i) => ({ id: `${id}-s${i}`, animated: false, hasSound: false, soundMs: null })),
});

const setup = async (packs: StickerPack[], onPick = vi.fn(), favs: string[] = []) => {
  resetStickerFavorites();
  vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: favs, stickers: [] });
  vi.spyOn(api, 'listStickers').mockResolvedValue(packs);
  render(<StickerPicker user={{ id: 1, username: 'alex', role: 'admin' }} onPick={onPick} onClose={() => {}} />);
  await screen.findByRole('tab', { name: 'Todos' });
  await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(2));
  return onPick;
};

describe('StickerPicker "Todos" tab', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows stickers of every pack paginated, with pack tooltip, and picks on click', async () => {
    const onPick = await setup([mkPack('a', 'Gatos', 100), mkPack('b', 'Perros', 100)]);
    fireEvent.click(screen.getByRole('tab', { name: 'Todos' }));
    const grid = await screen.findByTestId('sticker-grid-all');
    const cells = grid.querySelectorAll('button.sticker-cell');
    expect(cells).toHaveLength(ALL_PAGE_SIZE);
    expect(cells[0]!.getAttribute('title')).toBe('Gatos');
    expect(cells[ALL_PAGE_SIZE - 1]!.getAttribute('title')).toBe('Perros');
    expect(grid.querySelector('img')!.getAttribute('loading')).toBe('lazy');

    fireEvent.click(screen.getByRole('button', { name: 'Mostrar más' }));
    expect(grid.querySelectorAll('button.sticker-cell')).toHaveLength(200);
    expect(screen.queryByRole('button', { name: 'Mostrar más' })).toBeNull();

    fireEvent.click(cells[0]!);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'a-s0' }));
  });

  it('filters by pack name ignoring case and accents', async () => {
    await setup([mkPack('a', 'Ratón', 3), mkPack('b', 'Perros', 4)]);
    fireEvent.click(screen.getByRole('tab', { name: 'Todos' }));
    fireEvent.change(screen.getByLabelText('Buscar paquete'), { target: { value: 'raton' } });
    expect(screen.getByTestId('sticker-grid-all').querySelectorAll('button.sticker-cell')).toHaveLength(3);
    fireEvent.change(screen.getByLabelText('Buscar paquete'), { target: { value: 'zzz' } });
    expect(screen.getByText('Sin resultados')).toBeTruthy();
  });

  it('favorites: empty state, star toggles in Todos, Favoritos tab lists and picks them', async () => {
    const onPick = await setup([mkPack('a', 'Gatos', 3)], vi.fn(), ['a-s1']);
    const setFav = vi.spyOn(api, 'setStickerFavorite').mockResolvedValue();
    fireEvent.click(screen.getByRole('tab', { name: 'Todos' }));
    const grid = await screen.findByTestId('sticker-grid-all');
    expect(grid.querySelectorAll('.sticker-fav.on')).toHaveLength(1);
    fireEvent.click(grid.querySelectorAll('.sticker-fav')[2]!);
    expect(setFav).toHaveBeenCalledWith('a-s2', true);
    // the server now has both; opening the tab refreshes from it
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['a-s1', 'a-s2'], stickers: [] });

    fireEvent.click(screen.getByRole('tab', { name: 'Favoritos' }));
    const fav = await screen.findByTestId('sticker-grid-fav');
    expect(fav.querySelectorAll('button.sticker-cell')).toHaveLength(2);
    fireEvent.click(fav.querySelector('button.sticker-cell')!);
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: 'a-s1' }));

    fireEvent.contextMenu(fav.querySelector('.sticker-item')!);
    expect(setFav).toHaveBeenCalledWith('a-s1', false);
    await waitFor(() => expect(screen.getByTestId('sticker-grid-fav').querySelectorAll('button.sticker-cell')).toHaveLength(1));
  });

  it('favorites: shows an explanatory empty state', async () => {
    await setup([mkPack('a', 'Gatos', 2)]);
    fireEvent.click(screen.getByRole('tab', { name: 'Favoritos' }));
    expect(screen.getByText(/Marca con la estrella/)).toBeTruthy();
  });
});
