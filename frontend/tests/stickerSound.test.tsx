import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { sliderToGain } from '../src/utils/volumeCurve.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StickerReactionLayer, StickerSoundControl } from '../src/components/StickerReactionLayer.js';
import { StickerPicker } from '../src/components/StickerPicker.js';
import {
  getStickerSoundPrefs,
  invalidateStickerSound,
  playStickerSound,
  resetStickerSoundForTests,
  setStickerSoundPrefs,
  STICKER_SOUND_BASE_GAIN,
} from '../src/utils/stickerSound.js';
import type { StickerPack, StickerReaction } from '../src/types/discord.js';

interface FakeSource { buffer: unknown; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; onended: (() => void) | null }
let sources: FakeSource[] = [];
let gains: Array<{ gain: { value: number } }> = [];
let ctxCount = 0;
let decodedLength = 48000;

class FakeAudioContext {
  state = 'running';
  destination = {};
  constructor() { ctxCount++; }
  resume = vi.fn(() => Promise.resolve());
  decodeAudioData = vi.fn(() => Promise.resolve({ duration: 1, length: decodedLength, numberOfChannels: 2 }));
  createBufferSource() {
    const s: FakeSource = { buffer: null, start: vi.fn(), stop: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), onended: null };
    sources.push(s);
    return s;
  }
  createGain() {
    const g = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
    gains.push(g);
    return g;
  }
}

const reaction = (id: string, userId = 1, over: Partial<StickerReaction> = {}): StickerReaction => ({
  reactionId: id, voiceChannelId: 1, userId, username: `u${userId}`, stickerId: 'aaaaaaaa-0001',
  animated: false, hasSound: true, soundMs: 900, sentAtMs: 0, ...over,
});

describe('sticker sounds', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    sources = [];
    gains = [];
    ctxCount = 0;
    decodedLength = 48000;
    localStorage.clear();
    resetStickerSoundForTests();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    Object.defineProperty(window, 'AudioContext', { value: FakeAudioContext, configurable: true });
    fetchMock = vi.fn(() => Promise.resolve(new Response(new ArrayBuffer(8), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('plays at a low fixed gain scaled by the user volume, and reuses the context and decoded buffer', async () => {
    expect(await playStickerSound('aaaaaaaa-0001', 1)).toBe(true);
    expect(gains[0]!.gain.value).toBeCloseTo(STICKER_SOUND_BASE_GAIN);
    expect(STICKER_SOUND_BASE_GAIN).toBeLessThan(0.5);
    setStickerSoundPrefs({ muted: false, volume: 0.5 });
    expect(await playStickerSound('aaaaaaaa-0001', 2)).toBe(true);
    expect(gains[1]!.gain.value).toBeCloseTo(STICKER_SOUND_BASE_GAIN * sliderToGain(0.5));
    expect(ctxCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/stickers/aaaaaaaa-0001/sound');
  });

  it('a new sound from the same sender cuts the previous one', async () => {
    await playStickerSound('aaaaaaaa-0001', 1);
    await playStickerSound('aaaaaaaa-0001', 1);
    expect(sources[0]!.stop).toHaveBeenCalled();
    expect(sources[1]!.stop).not.toHaveBeenCalled();
  });

  it('bounds decoded bytes, retains recently played sounds and leaves active sources alone', async () => {
    decodedLength = 786432; // 6 MiB stereo per decoded buffer
    await playStickerSound('a', 1);
    await playStickerSound('b', 2);
    await playStickerSound('a', 3); // refresh A, B becomes the oldest
    await playStickerSound('c', 4); // 18 MiB would exceed the 16 MiB cache budget
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sources.every((source) => !source.stop.mock.calls.length)).toBe(true);
    await playStickerSound('a', 5);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await playStickerSound('b', 6);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('deduplicates pending loads and invalidates edited sounds without stopping playback', async () => {
    await Promise.all([playStickerSound('edited', 1), playStickerSound('edited', 2)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    invalidateStickerSound('edited');
    expect(sources.every((source) => !source.stop.mock.calls.length)).toBe(true);
    await playStickerSound('edited', 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('plays sounds larger than the cache budget without retaining them', async () => {
    decodedLength = 3 * 1024 * 1024;
    expect(await playStickerSound('large', 1)).toBe(true);
    expect(await playStickerSound('large', 2)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does nothing when muted or at zero volume, and survives fetch/decode failures', async () => {
    setStickerSoundPrefs({ muted: true, volume: 1 });
    expect(await playStickerSound('aaaaaaaa-0001', 1)).toBe(false);
    setStickerSoundPrefs({ muted: false, volume: 0 });
    expect(await playStickerSound('aaaaaaaa-0001', 1)).toBe(false);
    expect(sources).toHaveLength(0);
    setStickerSoundPrefs({ muted: false, volume: 1 });
    fetchMock.mockResolvedValueOnce(new Response('x', { status: 404 }));
    expect(await playStickerSound('bbbbbbbb-0002', 1)).toBe(false);
  });

  it('persists preferences and the control mutes / changes volume', () => {
    render(<StickerSoundControl />);
    fireEvent.click(screen.getByRole('button', { name: 'Silenciar sonidos de stickers' }));
    expect(getStickerSoundPrefs().muted).toBe(true);
    expect(JSON.parse(localStorage.getItem('discord2.stickerSound')!)).toMatchObject({ muted: true });
    fireEvent.change(screen.getByRole('slider', { name: 'Volumen de sonidos de stickers' }), { target: { value: '0.4' } });
    expect(getStickerSoundPrefs()).toEqual({ muted: false, volume: 0.4 });
  });

  describe('in the reaction layer', () => {
    function mount(soundsEnabled = true) {
      let listener: (r: StickerReaction) => void = () => undefined;
      render(<StickerReactionLayer subscribe={(l) => ((listener = l), () => undefined)} soundsEnabled={soundsEnabled} />);
      return (r: StickerReaction) => act(() => listener(r));
    }

    it('plays the sound once per reaction, even if the event is delivered twice', async () => {
      const emit = mount();
      const r = reaction('x1');
      emit(r);
      emit(r);
      await waitFor(() => expect(sources).toHaveLength(1));
      expect(sources[0]!.start).toHaveBeenCalledTimes(1);
    });

    it('stays silent for stickers without sound and while deafened', async () => {
      const emit = mount(false);
      emit(reaction('x2'));
      emit(reaction('x3', 2, { hasSound: false }));
      await new Promise((r) => setTimeout(r, 30));
      expect(sources).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('StickerPicker sound editing', () => {
  const pack: StickerPack = {
    id: 'p1', name: 'Gatitos', author: null, userId: 1, username: 'ana', createdAt: 1,
    stickers: [{ id: 'aaaaaaaa-0001', animated: false, hasSound: false, soundMs: null }],
  };
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lets the owner assign a sound to a selected sticker (raw PUT) without sending it', async () => {
    const onPick = vi.fn();
    const fetchMock = vi.fn((url: string, _init?: RequestInit) =>
      Promise.resolve(
        new Response(JSON.stringify(url === '/api/stickers' ? { packs: [pack] } : { ok: true, soundMs: 900 }), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<StickerPicker user={{ id: 1, username: 'ana', role: 'member' }} onPick={onPick} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Editar sonidos' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sticker' }));
    expect(onPick).not.toHaveBeenCalled();
    const file = new File(['snd'], 'hola.mp3');
    fireEvent.change(document.querySelector('input[accept*=".mp3"]') as HTMLInputElement, { target: { files: [file] } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => u === '/api/stickers/aaaaaaaa-0001/sound' && (i as RequestInit).method === 'PUT')).toBe(true));
    const put = fetchMock.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === 'PUT')!;
    expect((put[1] as RequestInit).body).toBe(file);
  });

  it('does not offer sound editing to other users', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ packs: [pack] })))));
    render(<StickerPicker user={{ id: 5, username: 'zed', role: 'member' }} onPick={() => undefined} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    expect(screen.queryByRole('button', { name: 'Editar sonidos' })).toBeNull();
  });
});
