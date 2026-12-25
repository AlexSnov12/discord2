import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { SavedPlaylists } from '../src/components/SavedPlaylists.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { SavedPlaylistDetail, SavedPlaylistSummary } from '../src/types/discord.js';

const summary = (over: Partial<SavedPlaylistSummary> = {}): SavedPlaylistSummary => ({
  id: 1,
  name: 'Mi lista',
  source: 'youtube',
  sourceUrl: 'https://www.youtube.com/playlist?list=PLabcdefghijk123',
  createdBy: 'ana',
  createdAt: 1,
  updatedAt: 1,
  trackCount: 2,
  totalDurationSec: 125,
  thumbnail: null,
  canDelete: true,
  ...over,
});
const detail = (over: Partial<SavedPlaylistDetail> = {}): SavedPlaylistDetail => ({
  ...summary(),
  tracks: [
    { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno', channel: 'Canal A', durationSec: 61, thumbnail: 'https://i.ytimg.com/a.jpg' },
    { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Dos', channel: null, durationSec: 64, thumbnail: null },
  ],
  ...over,
});

afterEach(() => vi.restoreAllMocks());

async function openWindow(onAddMany = vi.fn()) {
  render(<SavedPlaylists onAddMany={onAddMany} />);
  fireEvent.click(screen.getByRole('button', { name: /Playlists guardadas/ }));
  await screen.findByText('Mi lista');
  return onAddMany;
}

describe('SavedPlaylists', () => {
  it('does not query the server until the window is opened', () => {
    const list = vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([]);
    render(<SavedPlaylists onAddMany={vi.fn()} />);
    expect(list).not.toHaveBeenCalled();
  });

  it('lists saved playlists and expands one to show title, channel, duration and thumbnail', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    const get = vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    await openWindow();
    fireEvent.click(screen.getByRole('button', { name: /Mi lista/, expanded: false }));
    await screen.findByText('Uno');
    expect(get).toHaveBeenCalledWith(1);
    expect(screen.getByText(/Canal A · 1:01/)).toBeTruthy();
    expect(document.querySelector('img.search-thumb')?.getAttribute('src')).toBe('https://i.ytimg.com/a.jpg');
  });

  it('searches songs inside every saved list and by list name', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([
      summary(),
      summary({ id: 2, name: 'Fiesta', source: 'spotify' }),
    ]);
    const get = vi.spyOn(api, 'getSavedPlaylist').mockImplementation(async (id: number) =>
      id === 1
        ? detail()
        : detail({
            ...summary({ id: 2, name: 'Fiesta', source: 'spotify' }),
            tracks: [
              { id: 9, url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Video oficial', sourceArtist: 'Rosalía', sourceTitle: 'Despechá', channel: null, durationSec: null, thumbnail: null },
              { id: 10, url: 'https://www.youtube.com/watch?v=ddddddddddd', title: 'Otra', channel: null, durationSec: null, thumbnail: null },
            ],
          }),
    );
    const onAddMany = await openWindow();
    const input = screen.getByRole('searchbox', { name: /Buscar en las playlists guardadas/ });

    // Sin tildes y por artista original: abre «Fiesta» solo con la canción encontrada.
    fireEvent.change(input, { target: { value: 'rosalia despecha' } });
    await screen.findByText('Rosalía - Despechá');
    expect(get).toHaveBeenCalledWith(1);
    expect(get).toHaveBeenCalledWith(2);
    expect(screen.queryByText('Otra')).toBeNull();
    expect(screen.queryByText('Mi lista')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Añadir Rosalía - Despechá a la cola' }));
    expect(onAddMany).toHaveBeenCalledWith([{ url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Rosalía - Despechá' }], false);

    // Por nombre de lista: la tarjeta aparece sin abrir.
    fireEvent.change(input, { target: { value: 'mi lista' } });
    expect(screen.getByText('Mi lista')).toBeInTheDocument();
    expect(screen.queryByText('Fiesta')).toBeNull();
    expect(screen.queryByText('Uno')).toBeNull();

    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText('Sin coincidencias')).toBeInTheDocument();
  });

  it('adds the whole list to the queue, or plays it, in a single call', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    const onAddMany = await openWindow();
    fireEvent.click(screen.getByRole('button', { name: 'Añadir Mi lista a la cola' }));
    await waitFor(() => expect(onAddMany).toHaveBeenCalledTimes(1));
    expect(onAddMany.mock.calls[0]).toEqual([
      [
        { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno' },
        { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Dos' },
      ],
      false,
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Reproducir Mi lista' }));
    await waitFor(() => expect(onAddMany).toHaveBeenCalledTimes(2));
    expect(onAddMany.mock.calls[1]![1]).toBe(true);
  });

  it('refresh updates the contents through the API', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    const refresh = vi.spyOn(api, 'refreshSavedPlaylist').mockResolvedValue(
      detail({ trackCount: 1, tracks: [{ url: 'https://www.youtube.com/watch?v=ccccccccccc', title: 'Nueva', channel: null, durationSec: null, thumbnail: null }] }),
    );
    await openWindow();
    fireEvent.click(screen.getByRole('button', { name: 'Actualizar Mi lista' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledWith(1));
    await screen.findByText(/1 pistas/);
  });

  it('only shows delete when allowed and confirms before deleting', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary({ id: 1, canDelete: false }), summary({ id: 2, name: 'Mía', canDelete: true })]);
    const del = vi.spyOn(api, 'deleteSavedPlaylist').mockResolvedValue();
    render(<SavedPlaylists onAddMany={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Playlists guardadas/ }));
    await screen.findByText('Mía');
    expect(screen.queryByRole('button', { name: 'Borrar Mi lista' })).toBeNull();

    vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Borrar Mía' }));
    expect(del).not.toHaveBeenCalled();
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Borrar Mía' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith(2));
    await waitFor(() => expect(screen.queryByText('Mía')).toBeNull());
  });
});

describe('Ventana de playlists guardadas', () => {
  const trigger = () => screen.getByRole('button', { name: 'Playlists guardadas' });

  it('opens as a modal dialog, closes with Escape and returns focus to its button', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    await openWindow();
    expect(screen.getByRole('dialog', { name: 'Playlists guardadas' }).getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cerrar' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('reopens with every card closed, so no card is left without its songs', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    await openWindow();
    fireEvent.click(screen.getByRole('button', { name: /Mi lista/, expanded: false }));
    await screen.findByText('Uno');
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }));
    fireEvent.click(trigger());
    await screen.findByRole('button', { name: /Mi lista/, expanded: false });
    expect(screen.queryByText('Cargando…')).toBeNull();
  });

  it('keeps Tab inside the dialog', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    await openWindow();
    const first = screen.getByRole('button', { name: 'Pegar lista' });
    // En orden del documento el buscador va tras las tarjetas (jsdom 26 devolvía las coincidencias agrupadas
    // por selector, no en orden del documento, y daba por último el botón de borrar).
    const last = screen.getByRole('searchbox', { name: /buscar en las playlists guardadas/i });
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('shows the blank tape empty state, with the paste form one click away', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([]);
    render(<SavedPlaylists onAddMany={vi.fn()} />);
    fireEvent.click(trigger());
    await screen.findByText('Cinta en blanco');
    fireEvent.click(screen.getByRole('button', { name: 'Pegar una lista' }));
    expect(screen.getByLabelText('Canciones, una por línea')).toBeTruthy();
  });

  it('offers a retry when the lists cannot be loaded', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockRejectedValueOnce(new Error('caído')).mockResolvedValue([summary()]);
    render(<SavedPlaylists onAddMany={vi.fn()} />);
    fireEvent.click(trigger());
    fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));
    await screen.findByText('Mi lista');
  });

  it('draws a cassette per list with its initials', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    await openWindow();
    expect(document.querySelector('.saved-card .cassette-art text')?.textContent).toBe('ML');
  });
});

describe('Guardar from the import preview', () => {
  it('saves the previewed playlist through the API and closes the preview', async () => {
    vi.spyOn(api, 'getPlaylistPreview').mockResolvedValue({
      source: 'youtube',
      sourceUrl: 'https://www.youtube.com/playlist?list=PLabcdefghijk123',
      title: 'Previa',
      channel: null,
      tracks: [{ url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno', channel: null, durationSec: null, thumbnail: null }],
    });
    const save = vi.spyOn(api, 'saveYouTubePlaylist').mockResolvedValue(detail());
    render(
      <PlaylistPanel
        playlist={{ queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: 0 }}
        error={null}
        joined={false}
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        onAdd={vi.fn()}
        onAddMany={vi.fn()}
        onControl={vi.fn()}
        onRemove={vi.fn()}
        onMove={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText(/Busca una canción/), {
      target: { value: 'https://www.youtube.com/playlist?list=PLabcdefghijk123' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Añadir/ }));
    await screen.findByText('Previa');
    fireEvent.click(screen.getByRole('button', { name: /Guardar/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('https://www.youtube.com/playlist?list=PLabcdefghijk123'));
    await waitFor(() => expect(screen.queryByText('Previa')).toBeNull());
  });
});
