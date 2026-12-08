import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { PlaylistPreview } from '../src/types/discord.js';

const preview: PlaylistPreview = {
  source: 'youtube',
  sourceUrl: 'https://www.youtube.com/playlist?list=PLabcdefghijk123',
  title: 'Mi lista',
  channel: 'Ana',
  tracks: [
    { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', title: 'Uno', channel: 'Canal A', durationSec: 61, thumbnail: null },
    { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', title: 'Dos', channel: null, durationSec: null, thumbnail: null },
  ],
};

function setup() {
  const props = { onAdd: vi.fn(), onAddMany: vi.fn() };
  render(
    <PlaylistPanel
      playlist={{ queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: 0 }}
      error={null}
      joined={false}
      onJoin={vi.fn()}
      onLeave={vi.fn()}
      onControl={vi.fn()}
      onRemove={vi.fn()}
      onMove={vi.fn()}
      {...props}
    />,
  );
  return props;
}

const paste = (url: string) => {
  fireEvent.change(screen.getByPlaceholderText(/Busca una canción/), { target: { value: url } });
  fireEvent.click(screen.getByRole('button', { name: /Añadir/ }));
};

afterEach(() => vi.restoreAllMocks());

describe('YouTube playlist import in the panel', () => {
  it('previews a playlist link and adds every track in one call', async () => {
    const spy = vi.spyOn(api, 'getPlaylistPreview').mockResolvedValue(preview);
    const { onAdd, onAddMany } = setup();
    paste('https://www.youtube.com/playlist?list=PLabcdefghijk123');
    await screen.findByText('Mi lista');
    expect(spy).toHaveBeenCalledWith('https://www.youtube.com/playlist?list=PLabcdefghijk123');
    expect(screen.getByText('Uno')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Añadir todas a la cola/ }));
    expect(onAddMany).toHaveBeenCalledWith(
      [
        { url: preview.tracks[0]!.url, title: 'Uno' },
        { url: preview.tracks[1]!.url, title: 'Dos' },
      ],
      false,
    );
    expect(onAdd).not.toHaveBeenCalled();
    expect(screen.queryByText('Mi lista')).toBeNull();
  });

  it('adds single tracks from the preview with a per-row button and keeps the preview open', async () => {
    vi.spyOn(api, 'getPlaylistPreview').mockResolvedValue(preview);
    const { onAdd, onAddMany } = setup();
    paste('https://www.youtube.com/playlist?list=PLabcdefghijk123');
    await screen.findByText('Mi lista');
    fireEvent.click(screen.getByRole('button', { name: 'Añadir «Dos» a la cola' }));
    expect(onAdd).toHaveBeenCalledWith(preview.tracks[1]!.url, 'Dos');
    expect(onAddMany).not.toHaveBeenCalled();
    // Still open so more tracks can be picked, and the row shows it was added.
    expect(screen.getByText('Mi lista')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Añadir «Dos» a la cola' })).toHaveTextContent('Añadida');
    expect(screen.getByRole('button', { name: 'Añadir «Uno» a la cola' })).toHaveTextContent('Añadir');
    fireEvent.click(screen.getByRole('button', { name: 'Añadir «Uno» a la cola' }));
    expect(onAdd).toHaveBeenLastCalledWith(preview.tracks[0]!.url, 'Uno');
    expect(onAdd).toHaveBeenCalledTimes(2);
  });

  it('offers "Añadir y reproducir" and "Solo este vídeo" for watch?v=…&list=… links', async () => {
    vi.spyOn(api, 'getPlaylistPreview').mockResolvedValue(preview);
    const { onAdd, onAddMany } = setup();
    const link = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabcdefghijk123';
    paste(link);
    await screen.findByText('Mi lista');
    fireEvent.click(screen.getByRole('button', { name: /Añadir y reproducir/ }));
    expect(onAddMany.mock.calls[0]![1]).toBe(true);

    paste(link);
    await screen.findByText('Mi lista');
    fireEvent.click(screen.getByRole('button', { name: /Solo este vídeo/ }));
    expect(onAdd).toHaveBeenCalledWith(link, undefined);
  });

  it('adds plain links and Shorts directly without importing', async () => {
    const spy = vi.spyOn(api, 'getPlaylistPreview');
    const { onAdd } = setup();
    paste('https://www.youtube.com/shorts/dQw4w9WgXcQ');
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('https://www.youtube.com/shorts/dQw4w9WgXcQ', undefined));
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows the error when the import fails and does not add anything', async () => {
    vi.spyOn(api, 'getPlaylistPreview').mockRejectedValue(new Error('Could not import the playlist'));
    const { onAdd, onAddMany } = setup();
    paste('https://www.youtube.com/playlist?list=PLabcdefghijk123');
    await screen.findByText('Could not import the playlist');
    expect(onAdd).not.toHaveBeenCalled();
    expect(onAddMany).not.toHaveBeenCalled();
  });
});
