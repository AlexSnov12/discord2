import { describe, expect, it } from 'vitest';
import {
  NATIVE_LOST_RECENT_MS,
  engineLostRecently,
  waitForNativeEngine,
} from '../src/utils/nativeRestart.js';

function fakeClock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe('engineLostRecently', () => {
  it('solo una caída reciente', () => {
    expect(engineLostRecently(0, 5000)).toBe(false);
    expect(engineLostRecently(1000, 3000)).toBe(true);
    expect(engineLostRecently(1000, 1000 + NATIVE_LOST_RECENT_MS + 1)).toBe(false);
  });
});

describe('waitForNativeEngine', () => {
  it('espera hasta que el motor reiniciado responde', async () => {
    const clock = fakeClock();
    let calls = 0;
    const res = await waitForNativeEngine(async () => ++calls >= 4, { ...clock, pollMs: 1000, timeoutMs: 20_000 });
    expect(res).toEqual({ ok: true, ms: 3000 });
    expect(calls).toBe(4);
  });

  it('se rinde al pasar el tiempo y no se pasa de él', async () => {
    const clock = fakeClock();
    let calls = 0;
    const res = await waitForNativeEngine(
      async () => {
        calls++;
        return false;
      },
      { ...clock, pollMs: 1000, timeoutMs: 5000 },
    );
    expect(res.ok).toBe(false);
    expect(res.ms).toBeLessThanOrEqual(5000);
    expect(calls).toBe(6); // a los 0, 1, 2, 3, 4 y 5 s
  });

  it('un error al conectar cuenta como «aún no» y cancelar corta la espera', async () => {
    const clock = fakeClock();
    let calls = 0;
    let cancelled = false;
    const res = await waitForNativeEngine(
      async () => {
        calls++;
        if (calls === 2) cancelled = true;
        throw new Error('ECONNREFUSED');
      },
      { ...clock, isCancelled: () => cancelled },
    );
    expect(res.ok).toBe(false);
    expect(calls).toBe(2);
  });
});
