import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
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

  const base = {
    clockOffsetMs: 0,
    error: null,
    onClearError: vi.fn(),
    onControl: vi.fn(),
    onSend: vi.fn(),
    currentUser: { username: 'ana', role: 'member' as const },
  };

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
    const state: JellyfinState = { item: item(), isPlaying: false, positionSec: 30, updatedAtMs: Date.now(), startedBy: 'ana', queue: [] };
    render(<JellyfinPanel {...base} onControl={onControl} state={state} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reproducir para todos' }));
    expect(onControl).toHaveBeenCalledWith('play', 30);
    expect(screen.getByText('Peli (2019)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Parar para todos' }));
    expect(onControl).toHaveBeenCalledWith('stop');
    expect(screen.getByRole('button', { name: 'Siguiente de la cola' })).toBeDisabled();
    expect(screen.getByText('Cola vacía')).toBeInTheDocument();
  });

  it('shows the reaction button and layer over the video', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'jellyfinPlayback').mockReturnValue(new Promise(() => {}));
    const state: JellyfinState = { item: item(), isPlaying: false, positionSec: 0, updatedAtMs: Date.now(), startedBy: 'ana', queue: [] };
    render(
      <JellyfinPanel
        {...base}
        state={state}
        reactions={{ user: null, cooldownUntil: 0, onReact: vi.fn() }}
        reactionLayer={<div data-testid="capa-reacciones" />}
      />,
    );
    expect(await screen.findByTestId('capa-reacciones')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reaccionar/i })).toBeInTheDocument();
  });

  it('adds titles and whole series to the shared queue', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({
      items: [item(), item({ id: VIEW, name: 'Serie', type: 'Series', isFolder: true, playable: false })],
    });
    const queue = vi.spyOn(api, 'jellyfinQueue').mockResolvedValueOnce({ ok: true, added: 1, requested: 1 }).mockResolvedValueOnce({ ok: true, added: 8, requested: 8 });
    render(<JellyfinPanel {...base} state={INITIAL_JELLYFIN} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Añadir Peli a la cola' }));
    expect(await screen.findByText('«Peli» va a la cola')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Añadir todo Serie a la cola' }));
    expect(await screen.findByText('8 títulos a la cola')).toBeInTheDocument();
    expect(queue).toHaveBeenNthCalledWith(1, MOVIE);
    expect(queue).toHaveBeenNthCalledWith(2, VIEW);
  });

  it('hides the controls and cursor in fullscreen until the mouse moves', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'jellyfinPlayback').mockReturnValue(new Promise(() => {}));
    const state: JellyfinState = { item: item(), isPlaying: true, positionSec: 0, updatedAtMs: Date.now(), startedBy: 'ana', queue: [] };
    const { container } = render(<JellyfinPanel {...base} state={state} />);
    await screen.findByRole('button', { name: 'Pausar para todos' });
    const column = container.querySelector('.jellyfin-player') as HTMLElement;
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => column });
      act(() => {
        document.dispatchEvent(new Event('fullscreenchange'));
      });
      expect(column).toHaveClass('is-fs');
      expect(column).not.toHaveClass('controls-hidden');
      act(() => {
        vi.advanceTimersByTime(3100);
      });
      expect(column).toHaveClass('controls-hidden');
      act(() => {
        fireEvent.mouseMove(column);
      });
      expect(column).not.toHaveClass('controls-hidden');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    }
  });

  it('edits the queue: play now, reorder and remove only own entries', async () => {
    vi.spyOn(api, 'jellyfinStatus').mockResolvedValue({ configured: true, reachable: true });
    vi.spyOn(api, 'jellyfinViews').mockResolvedValue({ items: [] });
    vi.spyOn(api, 'jellyfinPlayback').mockReturnValue(new Promise(() => {}));
    const onSend = vi.fn();
    const onControl = vi.fn();
    const state: JellyfinState = {
      item: item(),
      isPlaying: true,
      positionSec: 0,
      updatedAtMs: Date.now(),
      startedBy: 'ana',
      queue: [
        { ...item({ id: 'c'.repeat(32), name: 'Dos' }), queueId: 1, addedBy: 'ana' },
        { ...item({ id: 'd'.repeat(32), name: 'Tres' }), queueId: 2, addedBy: 'beto' },
      ],
    };
    render(<JellyfinPanel {...base} onSend={onSend} onControl={onControl} state={state} />);
    expect(await screen.findByText('A continuación (2)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Siguiente de la cola' }));
    expect(onControl).toHaveBeenCalledWith('next');
    fireEvent.click(screen.getByRole('button', { name: 'Ver Tres ahora' }));
    expect(onSend).toHaveBeenCalledWith({ type: 'jellyfin:queuePlay', queueId: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Subir Tres' }));
    expect(onSend).toHaveBeenCalledWith({ type: 'jellyfin:queueMove', queueId: 2, toIndex: 0 });
    expect(screen.getByRole('button', { name: 'Subir Dos' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Quitar Dos de la cola' }));
    expect(onSend).toHaveBeenCalledWith({ type: 'jellyfin:queueRemove', queueId: 1 });
    expect(screen.queryByRole('button', { name: 'Quitar Tres de la cola' })).toBeNull();
  });
});
