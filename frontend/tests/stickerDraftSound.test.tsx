import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useStickerDraft } from '../src/utils/useStickerDraft.js';

const created: string[] = [];
const revoked: string[] = [];
const probes: HTMLAudioElement[] = [];

function stubUrlsAndAudio() {
  let n = 0;
  // jsdom has no object URLs: stand-ins that record what was made and freed.
  Object.assign(URL, {
    createObjectURL: () => {
      const url = `blob:sound-${++n}`;
      created.push(url);
      return url;
    },
    revokeObjectURL: (url: string) => {
      revoked.push(url);
    },
  });
  const RealAudio = window.Audio;
  vi.stubGlobal('Audio', function FakeAudio() {
    const el = new RealAudio();
    probes.push(el);
    return el;
  });
}

const sound = (name = 'a.mp3') => new File(['x'], name, { type: 'audio/mpeg' });

const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };

afterEach(() => {
  cleanup(); // unmount while the stand-in object URLs still exist
  Object.assign(URL, { createObjectURL: original.create, revokeObjectURL: original.revoke });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  created.length = 0;
  revoked.length = 0;
  probes.length = 0;
});

describe('useStickerDraft sound', () => {
  it('frees the sound being measured when the creator closes first', () => {
    stubUrlsAndAudio();
    const { result, unmount } = renderHook(() => useStickerDraft());
    act(() => result.current.pickSound(sound()));
    expect(created).toEqual(['blob:sound-1']);
    unmount();
    expect(revoked).toEqual(['blob:sound-1']);
  });

  it('a second sound picked before the first was measured replaces it', () => {
    stubUrlsAndAudio();
    const { result } = renderHook(() => useStickerDraft());
    act(() => result.current.pickSound(sound('a.mp3')));
    act(() => result.current.pickSound(sound('b.mp3')));
    expect(revoked).toEqual(['blob:sound-1']);
    // The first one finishing late changes nothing.
    act(() => probes[0]!.onloadedmetadata?.(new Event('loadedmetadata')));
    expect(result.current.sound).toBeNull();
    act(() => probes[1]!.onloadedmetadata?.(new Event('loadedmetadata')));
    expect(result.current.sound?.url).toBe('blob:sound-2');
  });
});
