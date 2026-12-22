import { Profiler } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render } from '@testing-library/react';
import { PlaylistPanel } from '../src/components/PlaylistPanel.js';
import type { PlaylistState } from '../src/types/discord.js';

const playing: PlaylistState = {
  queue: [{ id: 1, url: 'https://cdn.example.com/song.mp3', title: 'Canción' }],
  currentIndex: 0,
  isPlaying: true,
  positionSec: 0,
  updatedAtMs: Date.now(),
};

function renderPanel(background: boolean) {
  let commits = 0;
  render(
    <Profiler id="playlist" onRender={() => (commits += 1)}>
      <PlaylistPanel
        playlist={playing}
        error={null}
        onAdd={vi.fn()}
        onControl={vi.fn()}
        onRemove={vi.fn()}
        onMove={vi.fn()}
        joined={false}
        onJoin={vi.fn()}
        onLeave={vi.fn()}
        background={background}
      />
    </Profiler>,
  );
  return () => commits;
}

async function commitsOver(seconds: number, count: () => number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  const before = count();
  // One second per act: a single long act would batch every tick into one commit.
  for (let i = 0; i < seconds; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
  }
  return count() - before;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('playlist clock', () => {
  it('the open panel ticks its position every second', async () => {
    vi.useFakeTimers();
    const count = renderPanel(false);
    expect(await commitsOver(5, count)).toBeGreaterThanOrEqual(4);
  });

  it('in the background the panel does not repaint every second', async () => {
    vi.useFakeTimers();
    const count = renderPanel(true);
    expect(await commitsOver(5, count)).toBe(0);
  });
});
