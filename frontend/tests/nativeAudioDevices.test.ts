import { describe, expect, it } from 'vitest';
import {
  applyNativeDeviceEvent,
  applyNativeDeviceStatus,
  nativeDeviceNotices,
  nativeDeviceStatusLabel,
  NATIVE_DEVICES_OK,
} from '../src/utils/nativeAudioDevices.js';
import { micStartFailureMessage } from '../src/utils/micUnavailable.js';

describe('native audio device availability', () => {
  it('no microphone at start → listen-only notice, cleared when one opens', () => {
    const missing = applyNativeDeviceEvent(NATIVE_DEVICES_OK, { kind: 'input', state: 'unavailable' });
    expect(missing).toEqual({ input: 'missing', output: 'ok' });
    expect(nativeDeviceStatusLabel(missing)).toBe('Solo escuchando: sin micrófono');
    expect(nativeDeviceNotices(missing)).toEqual([expect.stringContaining('No hay micrófono: estás solo escuchando')]);
    const back = applyNativeDeviceEvent(missing, { kind: 'input', state: 'reopened' });
    expect(back).toEqual(NATIVE_DEVICES_OK);
    expect(nativeDeviceNotices(back)).toEqual([]);
    expect(nativeDeviceStatusLabel(back)).toBeNull();
  });

  it('a lost device and a missing output are reported separately', () => {
    let d = applyNativeDeviceEvent(NATIVE_DEVICES_OK, { kind: 'input', state: 'lost' });
    d = applyNativeDeviceEvent(d, { kind: 'output', state: 'unavailable' });
    expect(d).toEqual({ input: 'lost', output: 'missing' });
    expect(nativeDeviceStatusLabel(d)).toBe('Esperando el micrófono');
    expect(nativeDeviceNotices(d)).toHaveLength(2);
    d = applyNativeDeviceEvent(d, { kind: 'input', state: 'opened' });
    expect(nativeDeviceStatusLabel(d)).toBe('Sin salida de audio');
  });

  it('ignores unknown kinds and states and keeps the same object when nothing changes', () => {
    expect(applyNativeDeviceEvent(NATIVE_DEVICES_OK, { kind: 'camera', state: 'lost' })).toBe(NATIVE_DEVICES_OK);
    expect(applyNativeDeviceEvent(NATIVE_DEVICES_OK, { kind: 'input', state: 'weird' })).toBe(NATIVE_DEVICES_OK);
    expect(applyNativeDeviceEvent(NATIVE_DEVICES_OK, { kind: 'input', state: 'switched' })).toBe(NATIVE_DEVICES_OK);
  });

  it('status: protocol 2 fields drive availability; older engines leave it alone', () => {
    expect(applyNativeDeviceStatus(NATIVE_DEVICES_OK, { mic_available: false })).toEqual({ input: 'missing', output: 'ok' });
    expect(applyNativeDeviceStatus(NATIVE_DEVICES_OK, {})).toBe(NATIVE_DEVICES_OK);
    const lost = { input: 'lost' as const, output: 'ok' as const };
    expect(applyNativeDeviceStatus(lost, { mic_available: false, output_available: true })).toBe(lost);
    expect(applyNativeDeviceStatus(lost, { mic_available: true })).toEqual(NATIVE_DEVICES_OK);
  });
});

describe('browser microphone start failures', () => {
  const err = (name: string) => Object.assign(new Error(name), { name });
  it('explains each getUserMedia failure and always keeps listen-only', () => {
    expect(micStartFailureMessage(err('NotFoundError'))).toMatch(/No hay micrófono: estás solo escuchando/);
    expect(micStartFailureMessage(err('NotAllowedError'))).toMatch(/Sin permiso de micrófono/);
    expect(micStartFailureMessage(err('NotReadableError'))).toMatch(/No se pudo abrir el micrófono/);
    expect(micStartFailureMessage(new Error('x'))).toMatch(/modo escucha/);
    expect(micStartFailureMessage(undefined)).toMatch(/modo escucha/);
  });
});
