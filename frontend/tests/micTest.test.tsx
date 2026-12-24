// @ts-expect-error -- Node built-in; the frontend has no @types/node. Tests run from frontend/.
import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { applyGain, cleanRecording, meterPosition, GOOD_ZONE_DB } from '../src/utils/micTest.js';
import { MicTestPanel } from '../src/components/MicTestPanel.js';
import { DEFAULT_AUDIO_SETTINGS } from '../src/utils/audioSettings.js';

describe('«Escúchate» mic test', () => {
  it('the cleaned copy is as long as the take and starts aligned with it', async () => {
    const wasm: Uint8Array<ArrayBuffer> = readFileSync('public/rnnoise/rnnoise.wasm');
    const rate = 48000;
    // Silence, then a 220 Hz tone from 0.5 s: the cleaned onset must stay near 0.5 s.
    const x = new Float32Array(rate);
    for (let i = rate / 2; i < rate; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
    const y = await cleanRecording(x, wasm, { attenuationDb: 22, gate: false });
    expect(y.length).toBe(x.length);
    const onset = y.findIndex((v) => Math.abs(v) > 0.05);
    expect(Math.abs(onset - rate / 2)).toBeLessThan(480);
  });

  it('level bar and gain', () => {
    expect(meterPosition(1)).toBe(1);
    expect(meterPosition(0)).toBe(0);
    expect(meterPosition(10 ** (GOOD_ZONE_DB.min / 20))).toBeCloseTo(0.5, 5);
    const s = Float32Array.from([0.5, -0.5]);
    applyGain(s, 4);
    expect(s[0]).toBeLessThan(1);
    expect(s[0]).toBeGreaterThan(0.9);
  });

  it('starts idle: only «Grabar», no capture until pressed', () => {
    render(<MicTestPanel settings={DEFAULT_AUDIO_SETTINGS} />);
    expect(screen.getByRole('button', { name: /Grabar/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Limpio/ })).toBeNull();
  });
});
