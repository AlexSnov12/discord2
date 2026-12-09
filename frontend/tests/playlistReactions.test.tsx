import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import { StickerReactionLayer } from '../src/components/StickerReactionLayer.js';
import { PLAYLIST_STREAM_ID } from '../src/utils/streamId.js';
import { playStickerSound } from '../src/utils/stickerSound.js';
import type { StickerReaction } from '../src/types/discord.js';

vi.mock('../src/utils/stickerSound.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/stickerSound.js')>();
  return { ...actual, playStickerSound: vi.fn().mockResolvedValue(true) };
});

let seq = 0;
const reaction = (over: Partial<StickerReaction> = {}): StickerReaction => ({
  reactionId: `pr-${++seq}`, voiceChannelId: 1, userId: 3, username: 'Ana', stickerId: 'aaaaaaaa-0001',
  streamId: PLAYLIST_STREAM_ID, animated: false, hasSound: true, soundMs: 500, sentAtMs: 0, ...over,
});

function renderPanel(soundsEnabled: boolean) {
  let listener: (r: StickerReaction) => void = () => undefined;
  const subscribe = (l: (r: StickerReaction) => void) => {
    listener = l;
    return () => undefined;
  };
  const view = render(
    <PlaylistPanel
      playlist={{ queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: Date.now() }}
      error={null}
      onAdd={vi.fn()}
      onControl={vi.fn()}
      onRemove={vi.fn()}
      onMove={vi.fn()}
      joined={false}
      onJoin={vi.fn()}
      onLeave={vi.fn()}
      reactionLayer={
        <StickerReactionLayer
          subscribe={subscribe}
          soundsEnabled={soundsEnabled}
          accept={(r) => r.streamId === PLAYLIST_STREAM_ID}
        />
      }
    />,
  );
  return { ...view, emit: (r: StickerReaction) => act(() => listener(r)) };
}

describe('Reacciones dentro del reproductor de la lista', () => {
  it('dibuja las reacciones dirigidas al video dentro del frame del reproductor, con sonido', () => {
    vi.mocked(playStickerSound).mockClear();
    const { container, emit } = renderPanel(true);
    emit(reaction());
    const img = screen.getByRole('img', { name: 'Sticker de Ana' });
    expect(container.querySelector('.player-frame')).toContainElement(img);
    expect(playStickerSound).toHaveBeenCalledWith('aaaaaaaa-0001', 3);
  });

  it('ignora reacciones generales o de transmisiones y respeta el ensordecido', () => {
    vi.mocked(playStickerSound).mockClear();
    const { emit } = renderPanel(false);
    emit(reaction({ username: 'General', streamId: null }));
    emit(reaction({ username: 'Stream', streamId: 'user-2:screen_share' }));
    expect(screen.queryByRole('img')).toBeNull();
    emit(reaction({ username: 'Muda' }));
    expect(screen.getByRole('img', { name: 'Sticker de Muda' })).toBeInTheDocument();
    expect(playStickerSound).not.toHaveBeenCalled();
  });
});

describe('Botón de reaccionar en los controles del reproductor de la lista', () => {
  it('abre el selector desde la barra de controles y envía el sticker al video', async () => {
    const { api } = await import('../src/api/client.js');
    const { fireEvent } = await import('@testing-library/react');
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(api, 'listStickers').mockResolvedValue([
      { id: 'p1', name: 'Gatitos', author: null, userId: 2, username: 'ana', createdAt: 1,
        stickers: [{ id: 'aaaaaaaa-0001', animated: false, hasSound: false, soundMs: null }] },
    ]);
    vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['aaaaaaaa-0001'], stickers: [] });
    const onReact = vi.fn();
    render(
      <PlaylistPanel
        playlist={{ queue: [], currentIndex: -1, isPlaying: false, positionSec: 0, updatedAtMs: Date.now() }}
        error={null}
        onAdd={vi.fn()}
        onControl={vi.fn()}
        onRemove={vi.fn()}
        onMove={vi.fn()}
        joined
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        reactions={{ user: { id: 1, username: 'alex', role: 'member' }, cooldownUntil: 0, onReact }}
      />,
    );
    const btn = document.querySelector('.playlist-react-anchor button') as HTMLButtonElement;
    expect(btn).toHaveAccessibleName('Reaccionar con sticker');
    fireEvent.click(btn);
    expect(document.querySelector('.playlist-picker-bar .sticker-picker.is-bar')).not.toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Sticker' }));
    expect(onReact).toHaveBeenCalledWith('aaaaaaaa-0001');
    expect(document.querySelector('.playlist-picker-bar')).toBeNull();
    expect(document.querySelector('.playlist-react-anchor .sticker-picker')).toBeNull();
  });
});
