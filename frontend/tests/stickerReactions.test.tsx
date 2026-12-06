import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_VISIBLE_REACTIONS,
  REACTION_DISPLAY_MS,
  REACTION_LEAVE_MS,
  StickerReactionLayer,
  useCooldownSeconds,
} from '../src/components/StickerReactionLayer.js';
import { normalizeStickerReaction } from '../src/state/useRoomStore.js';
import type { StickerReaction } from '../src/types/discord.js';
import { playStickerSound } from '../src/utils/stickerSound.js';

vi.mock('../src/utils/stickerSound.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/stickerSound.js')>();
  return {
    ...actual,
    playStickerSound: vi.fn().mockResolvedValue(true),
  };
});

let seq = 0;
const reaction = (userId: number, over: Partial<StickerReaction> = {}): StickerReaction => ({
  reactionId: `r${++seq}`, voiceChannelId: 1, userId, username: `u${userId}`,
  stickerId: `aaaaaaaa-00${userId}`, animated: false, hasSound: false, soundMs: null, sentAtMs: 0, ...over,
});

function setup(props?: { accept?: (r: StickerReaction) => boolean; soundsEnabled?: boolean }) {
  let listener: (r: StickerReaction) => void = () => undefined;
  const unsubscribe = vi.fn();
  const subscribe = (l: (r: StickerReaction) => void) => {
    listener = l;
    return unsubscribe;
  };
  const view = render(
    <StickerReactionLayer
      subscribe={subscribe}
      accept={props?.accept}
      soundsEnabled={props?.soundsEnabled}
    />,
  );
  return { ...view, emit: (r: StickerReaction) => act(() => listener(r)), unsubscribe };
}

describe('StickerReactionLayer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(playStickerSound).mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('shows a sticker with the sender name, then animates it out and removes it', () => {
    const { emit } = setup();
    emit(reaction(1));
    const img = screen.getByRole('img', { name: 'Sticker de u1' });
    expect(img).toHaveAttribute('src', '/api/stickers/aaaaaaaa-001/image');
    expect(img.closest('figure')).not.toHaveClass('leaving');

    act(() => void vi.advanceTimersByTime(REACTION_DISPLAY_MS));
    expect(screen.getByRole('img').closest('figure')).toHaveClass('leaving');
    act(() => void vi.advanceTimersByTime(REACTION_LEAVE_MS));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps one sticker per person: a new one replaces the old and restarts the timer', () => {
    const { emit } = setup();
    emit(reaction(1, { stickerId: 'aaaaaaaa-0001' }));
    act(() => void vi.advanceTimersByTime(3000));
    emit(reaction(1, { stickerId: 'aaaaaaaa-0002' }));
    expect(screen.getAllByRole('img')).toHaveLength(1);
    expect(screen.getByRole('img')).toHaveAttribute('src', '/api/stickers/aaaaaaaa-0002/image');
    act(() => void vi.advanceTimersByTime(REACTION_DISPLAY_MS - 1));
    expect(screen.getByRole('img').closest('figure')).not.toHaveClass('leaving');
  });

  it('limits how many are stacked, dropping the oldest', () => {
    const { emit } = setup();
    for (let u = 1; u <= MAX_VISIBLE_REACTIONS + 2; u++) emit(reaction(u));
    const names = screen.getAllByRole('img').map((i) => i.getAttribute('alt'));
    expect(names).toHaveLength(MAX_VISIBLE_REACTIONS);
    expect(names).not.toContain('Sticker de u1');
    expect(names).toContain(`Sticker de u${MAX_VISIBLE_REACTIONS + 2}`);
  });

  it('ignores a duplicated event and unsubscribes on unmount', () => {
    const { emit, unmount, unsubscribe } = setup();
    const r = reaction(1);
    emit(r);
    emit(r);
    expect(screen.getAllByRole('img')).toHaveLength(1);
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('filters reactions with accept before seen, sound, or rendering', () => {
    let allowOther = false;
    const { emit } = setup({
      accept: (r) => r.streamId === 'user-3:screen_share' || (allowOther && r.streamId === 'user-2:screen_share'),
    });

    const rejected = reaction(2, {
      reactionId: 'r-ana',
      hasSound: true,
      streamId: 'user-2:screen_share',
    });
    emit(rejected);
    emit(reaction(4, { reactionId: 'r-none', hasSound: true, streamId: null }));

    expect(screen.queryByRole('img')).toBeNull();
    expect(playStickerSound).not.toHaveBeenCalled();

    const accepted = reaction(3, {
      reactionId: 'r-luis',
      hasSound: true,
      streamId: 'user-3:screen_share',
    });
    emit(accepted);

    expect(screen.getByRole('img', { name: 'Sticker de u3' })).toBeInTheDocument();
    expect(playStickerSound).toHaveBeenCalledTimes(1);
    expect(playStickerSound).toHaveBeenCalledWith(accepted.stickerId, accepted.userId);

    // Una reacción rechazada no debe haber quedado marcada en `seen`
    allowOther = true;
    emit(rejected);
    expect(screen.getByRole('img', { name: 'Sticker de u2' })).toBeInTheDocument();
    expect(playStickerSound).toHaveBeenCalledTimes(2);
  });
});

describe('useCooldownSeconds', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('counts down in whole seconds and reaches 0', () => {
    const until = Date.now() + 10_000;
    const { result } = renderHook(() => useCooldownSeconds(until));
    expect(result.current).toBe(10);
    act(() => void vi.advanceTimersByTime(4000));
    expect(result.current).toBe(6);
    act(() => void vi.advanceTimersByTime(7000));
    expect(result.current).toBe(0);
  });

  it('is 0 when there is no cooldown', () => {
    expect(renderHook(() => useCooldownSeconds(0)).result.current).toBe(0);
  });
});

describe('normalizeStickerReaction', () => {
  it('accepts a server payload and rejects incomplete ones', () => {
    expect(
      normalizeStickerReaction({ type: 'sticker:reaction', reactionId: 'a', stickerId: 'b', userId: 2, username: 'x', hasSound: true, soundMs: 900 }),
    ).toMatchObject({ reactionId: 'a', stickerId: 'b', userId: 2, hasSound: true, soundMs: 900 });
    expect(normalizeStickerReaction({ stickerId: 'b' })).toBeNull();
    expect(normalizeStickerReaction({ reactionId: 'a' })).toBeNull();
  });

  it('reads valid streamId values and normalizes missing or invalid ones to null', () => {
    const base = {
      type: 'sticker:reaction',
      reactionId: 'r1',
      stickerId: 's1',
      userId: 3,
      username: 'ana',
    };
    expect(
      normalizeStickerReaction({ ...base, streamId: 'user-3:screen_share' })?.streamId,
    ).toBe('user-3:screen_share');
    expect(
      normalizeStickerReaction({ ...base, streamId: 'user-2:camera' })?.streamId,
    ).toBe('user-2:camera');
    expect(normalizeStickerReaction(base)?.streamId).toBeNull();
    expect(normalizeStickerReaction({ ...base, streamId: null })?.streamId).toBeNull();
    expect(normalizeStickerReaction({ ...base, streamId: '' })?.streamId).toBeNull();
    expect(normalizeStickerReaction({ ...base, streamId: 123 })?.streamId).toBeNull();
    expect(normalizeStickerReaction({ ...base, streamId: 'bad stream/id' })?.streamId).toBeNull();
    expect(normalizeStickerReaction({ ...base, streamId: 'a'.repeat(101) })?.streamId).toBeNull();
  });
});
