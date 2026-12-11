import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { JellyfinPanel } from '../src/components/JellyfinPanel.js';
import { api } from '../src/api/client.js';
import { INITIAL_JELLYFIN, jellyfinTitle, normalizeJellyfinState, type JellyfinState } from '../src/types/jellyfin.js';

const MOVIE = 'a'.repeat(32);
const VIEW = 'b'.repeat(32);

const item = (over: Record<string, unknown> = {}) => ({
  id: MOVIE,
  name: 'Peli',
  type: 'Movie',
  isFolder: false,
  playable: true,
  collectionType: null,
  seriesName: null,
  seasonName: null,
  indexNumber: null,
  parentIndexNumber: null,
  productionYear: 2019,
  runtimeSec: 5400,
  overview: null,
  childCount: null,
  hasImage: false,
  ...over,
});

describe('jellyfin helpers', () => {
  it('normalizes the shared state defensively', () => {
    expect(normalizeJellyfinState({})).toEqual(INITIAL_JELLYFIN);
    const s = normalizeJellyfinState({ state: { item: item(), isPlaying: true, positionSec: 12, updatedAtMs: 5, startedBy: 'ana' } });
    expect(s).toMatchObject({ isPlaying: true, positionSec: 12, startedBy: 'ana', item: { id: MOVIE } });
    expect(normalizeJellyfinState({ state: { item: { id: 3 }, positionSec: -4 } })).toMatchObject({ item: null, positionSec: 0 });
  });

  it('builds readable titles for movies and episodes', () => {
    expect(jellyfinTitle(item())).toBe('Peli (2019)');
    expect(jellyfinTitle(item({ name: 'Piloto', seriesName: 'Serie', parentIndexNumber: 1, indexNumber: 3 }))).toBe('Serie · T1E3 · Piloto');
  });
});

describe('JellyfinPanel', () => {
  beforeEach(() => vi.restoreAllMocks());

  const base = { clockOffsetMs: 0, error: null, onClearError: vi.fn(), onControl: vi.fn() };

  it('explains when Jellyfin is not configured', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: false, reachable: false });
    render(<JellyfinPanel {...base} state={INITIAL_JELLYFIN} />);
    expect(await screen.findByText('Sin proyector')).toBeInTheDocument();
  });

  it('offers a retry when Jellyfin is down', async () => {
    const status = vi
      .spyOn(api, 'jellyfinStatus')
      .mockResolvedValue({ configured: true, reachable: false, error: 'JELLYFIN_UNREACHABLE', message: 'x' });
    render(<JellyfinPanel {...base} state={INITIAL_JELLYFIN} />);
    expect(await screen.findByText('Jellyfin no responde: ¿está encendido?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /reintentar/i }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
  });

  it('browses libraries and picks a title for the group', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true, serverName: 'Casa' });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({
      items: [item({ id: VIEW, name: 'Películas', type: 'CollectionFolder', isFolder: true, playable: false, collectionType: 'movies' })],
    });
    const items = vi.spyOn(api, 'jellyfinItems').mockResolvedValue({ items: [item()], total: 1 });
    const watch = vi.spyOn(api, 'jellyfinWatch').mockResolvedValue({ ok: true });

    render(<JellyfinPanel {...base} state={INITIAL_JELLYFIN} />);
    expect(await screen.findByText('Casa')).toBeInTheDocument();
    expect(screen.getByText('Cinta en blanco')).toBeInTheDocument();
    fireEvent.click(await screen.findByText('Películas'));
    await waitFor(() => expect(items).toHaveBeenCalledWith({ parentId: VIEW, start: 0, limit: 100 }));
    fireEvent.click(await screen.findByRole('button', { name: 'Ver Peli con el grupo' }));
    await waitFor(() => expect(watch).toHaveBeenCalledWith(MOVIE));
  });

  it('sends shared play and stop controls', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'jellyfinPlayback').mockReturnValue(new Promise(() => {}));
    const onControl = vi.fn();
    const state: JellyfinState = { item: item(), isPlaying: false, positionSec: 30, updatedAtMs: Date.now(), startedBy: 'ana' };
    render(<JellyfinPanel {...base} onControl={onControl} state={state} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reproducir para todos' }));
    expect(onControl).toHaveBeenCalledWith('play', 30);
    expect(screen.getByText('Peli (2019)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Parar para todos' }));
    expect(onControl).toHaveBeenCalledWith('stop');
  });
});
