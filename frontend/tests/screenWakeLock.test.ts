import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdScreenAwake, screenWakeHolders } from '../src/utils/screenWakeLock.js';

afterEach(() => {
  delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
  delete (navigator as unknown as { wakeLock?: unknown }).wakeLock;
});

describe('screen wake lock', () => {
  it('desktop app: one keep-awake while any holder is active', () => {
    const setKeepAwake = vi.fn();
    (window as unknown as { discord2Desktop?: unknown }).discord2Desktop = { isDesktop: true, setKeepAwake };
    const a = holdScreenAwake();
    const b = holdScreenAwake();
    expect(setKeepAwake.mock.calls).toEqual([[true]]);
    a();
    a();
    expect(screenWakeHolders()).toBe(1);
    b();
    expect(setKeepAwake.mock.calls).toEqual([[true], [false]]);
  });

  it('browser / Android: Screen Wake Lock API, released when nobody holds it', async () => {
    const release = vi.fn(async () => undefined);
    const request = vi.fn(async () => ({ released: false, release }));
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const done = holdScreenAwake();
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('screen'));
    done();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('without any API it does nothing and never throws', () => {
    const done = holdScreenAwake();
    expect(screenWakeHolders()).toBe(1);
    done();
    expect(screenWakeHolders()).toBe(0);
  });
});
