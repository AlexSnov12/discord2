import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { SavedPlaylists } from '../src/components/SavedPlaylists.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { isSpotifyListUrl } from '../src/utils/playlistSync.js';
import type { SavedPlaylistDetail, SavedPlaylistSummary } from '../src/types/discord.js';

const summary = (over: Partial<SavedPlaylistSummary> = {}): SavedPlaylistSummary => ({
  id: 7,
  name: 'De Spotify',
  source: 'spotify',
  sourceUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
  createdBy: 'ana',
  createdAt: 1,
  updatedAt: 1,
  trackCount: 3,
  totalDurationSec: 0,
  thumbnail: null,
  canDelete: true,
  pendingCount: 0,
  doubtfulCount: 1,
  ...over,
});
const tracks = [
  { id: 1, status: 'ok' as const, sourceArtist: 'Bad Bunny', sourceTitle: 'DtMF', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'DtMF (Video Oficial)', channel: 'Bad Bunny', durationSec: 237, thumbnail: null },
  { id: 2, status: 'doubtful' as const, sourceArtist: 'Rosalía', sourceTitle: 'Despechá', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Despechá live', channel: 'Otro', durationSec: 190, thumbnail: null },
  { id: 3, status: 'unresolved' as const, sourceArtist: 'Nadie', sourceTitle: 'Rareza', url: '', title: 'Nadie - Rareza', channel: null, durationSec: null, thumbnail: null },
];
const detail = (over: Partial<SavedPlaylistDetail> = {}): SavedPlaylistDetail => ({ ...summary(), tracks, ...over });

afterEach(() => vi.restoreAllMocks());

async function open(props: Partial<React.ComponentProps<typeof SavedPlaylists>> = {}) {
  const onAddMany = vi.fn();
  render(<SavedPlaylists onAddMany={onAddMany} {...props} />);
  fireEvent.click(screen.getByRole('button', { name: /Playlists guardadas/ }));
  await screen.findByText('De Spotify');
  return onAddMany;
}

describe('isSpotifyListUrl', () => {
  it('only accepts open.spotify.com playlists and albums', () => {
    expect(isSpotifyListUrl('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=1')).toBe(true);
    expect(isSpotifyListUrl('https://open.spotify.com/album/37i9dQZF1DXcBWIGoYBM5M')).toBe(true);
    expect(isSpotifyListUrl('https://evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M')).toBe(false);
    expect(isSpotifyListUrl('https://open.spotify.com/track/37i9dQZF1DXcBWIGoYBM5M')).toBe(false);
  });
});

describe('Spotify / pasted saved lists', () => {
  it('shows the original artist - title, the YouTube match and a badge for doubtful or missing tracks', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    await open();
    expect(screen.getByText(/1 por revisar/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /De Spotify/, expanded: false }));
    await screen.findByText('Bad Bunny - DtMF');
    expect(screen.getByText(/→ DtMF \(Video Oficial\)/)).toBeTruthy();
    expect(screen.getByText('Coincidencia dudosa')).toBeTruthy();
    expect(screen.getByText('Sin resultado')).toBeTruthy();
  });

  it('queues only resolved tracks, labelled with the original artist - title', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    const onAddMany = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Añadir De Spotify a la cola' }));
    await waitFor(() => expect(onAddMany).toHaveBeenCalled());
    expect(onAddMany.mock.calls[0]![0]).toEqual([
      { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Bad Bunny - DtMF' },
      { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Rosalía - Despechá' },
    ]);
  });

  it('"Cambiar" searches YouTube and stores the chosen video through the API', async () => {
    vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    const search = vi.spyOn(api, 'searchMedia').mockResolvedValue([
      { id: 'ddddddddddd', title: 'Rosalía - Despechá (Official)', url: 'https://www.youtube.com/watch?v=ddddddddddd', channel: 'ROSALÍA', durationSec: 157, thumbnail: null },
    ]);
    const replace = vi.spyOn(api, 'replaceSavedTrack').mockResolvedValue(
      detail({ tracks: tracks.map((t) => (t.id === 2 ? { ...t, status: 'manual' as const, url: 'https://www.youtube.com/watch?v=ddddddddddd', title: 'Rosalía - Despechá (Official)' } : t)) }),
    );
    await open();
    fireEvent.click(screen.getByRole('button', { name: /De Spotify/, expanded: false }));
    await screen.findByText('Rosalía - Despechá');
    fireEvent.click(screen.getByRole('button', { name: 'Cambiar Rosalía - Despechá' }));
    expect((screen.getByLabelText('Buscar en YouTube') as HTMLInputElement).value).toBe('Rosalía Despechá');
    fireEvent.click(screen.getByRole('button', { name: 'Buscar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Elegir Rosalía - Despechá (Official)' }));
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(7, 2, {
        url: 'https://www.youtube.com/watch?v=ddddddddddd',
        title: 'Rosalía - Despechá (Official)',
        channel: 'ROSALÍA',
        durationSec: 157,
        thumbnail: null,
      }),
    );
    expect(search).toHaveBeenCalledWith('Rosalía Despechá');
    await waitFor(() => expect(screen.queryByLabelText('Buscar en YouTube')).toBeNull());
  });

  it('polls while tracks are pending and stops offering "buscando" once they are resolved', async () => {
    const list = vi
      .spyOn(api, 'listSavedPlaylists')
      .mockResolvedValueOnce([summary({ pendingCount: 2 })])
      .mockResolvedValue([summary({ pendingCount: 0 })]);
    await open({ pollMs: 20 });
    expect(screen.getByText(/buscando 2 en YouTube/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/buscando 2 en YouTube/)).toBeNull());
    const calls = list.mock.calls.length;
    await new Promise((r) => setTimeout(r, 100));
    expect(list.mock.calls.length).toBe(calls); // no more polling
  });

  it('"Pegar lista" sends name and text to the API and reloads', async () => {
    const list = vi.spyOn(api, 'listSavedPlaylists').mockResolvedValue([summary()]);
    vi.spyOn(api, 'getSavedPlaylist').mockResolvedValue(detail());
    const paste = vi.spyOn(api, 'savePastedPlaylist').mockResolvedValue(detail({ id: 9, name: 'Pegada', source: 'paste' }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Pegar lista/ }));
    fireEvent.change(screen.getByLabelText('Nombre de la lista pegada'), { target: { value: 'Pegada' } });
    fireEvent.change(screen.getByLabelText('Canciones, una por línea'), { target: { value: 'Queen - Bohemian Rhapsody' } });
    fireEvent.click(screen.getByRole('button', { name: /Guardar y buscar en YouTube/ }));
    await waitFor(() => expect(paste).toHaveBeenCalledWith('Pegada', 'Queen - Bohemian Rhapsody'));
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByLabelText('Canciones, una por línea')).toBeNull();
  });
});

describe('Spotify link in the add form', () => {
  const setup = () => {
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
      target: { value: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Añadir/ }));
  };

  it('previews the list, warns about the ~100 track limit and saves it', async () => {
    vi.spyOn(api, 'getSpotifyPreview').mockResolvedValue({
      source: 'spotify',
      sourceUrl: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
      title: 'Hits',
      tracks: [{ artist: 'Bad Bunny', title: 'DtMF', durationSec: 237 }],
    });
    const save = vi.spyOn(api, 'saveSpotifyPlaylist').mockResolvedValue(detail());
    setup();
    await screen.findByText('Hits');
    expect(screen.getByText(/~100 pistas/)).toBeTruthy();
    expect(screen.getByText('DtMF')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Guardar y buscar en YouTube/ }));
    await waitFor(() => expect(save).toHaveBeenCalledWith('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'));
    await waitFor(() => expect(screen.queryByText('Hits')).toBeNull());
  });

  it('shows the server message when the list is private', async () => {
    vi.spyOn(api, 'getSpotifyPreview').mockRejectedValue(new Error('La lista es privada o no existe.'));
    setup();
    await screen.findByText('La lista es privada o no existe.');
  });
});
