import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAppWindowVisible, subscribeAppWindowVisibility } from '../src/utils/windowVisibility.js';

describe('desktop visibility', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the initial hidden state when the page loads in the tray', async () => {
    vi.stubGlobal('discord2Desktop', {
      isDesktop: true,
      platform: 'win32',
      getWindowVisibility: async () => ({ visible: false }),
    });
    const changed = vi.fn();
    const unsubscribe = subscribeAppWindowVisibility(changed);
    try {
      await vi.waitFor(() => expect(getAppWindowVisible()).toBe(false));
      expect(changed).toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('ignores a stale initial reply and shares one shell subscription', async () => {
    let push!: (p: { visible: boolean }) => void;
    let reply!: (p: { visible: boolean }) => void;
    const stop = vi.fn();
    const subscribe = vi.fn((cb: typeof push) => { push = cb; return stop; });
    vi.stubGlobal('discord2Desktop', {
      isDesktop: true,
      platform: 'win32',
      getWindowVisibility: () => new Promise((resolve) => { reply = resolve; }),
      onWindowVisibility: subscribe,
    });
    const first = subscribeAppWindowVisibility(vi.fn());
    const second = subscribeAppWindowVisibility(vi.fn());
    try {
      expect(subscribe).toHaveBeenCalledTimes(1);
      push({ visible: false });
      reply({ visible: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(getAppWindowVisible()).toBe(false);
      push({ visible: true });
      expect(getAppWindowVisible()).toBe(true);
    } finally {
      first();
      expect(stop).not.toHaveBeenCalled();
      second();
      expect(stop).toHaveBeenCalledTimes(1);
    }
  });
});
