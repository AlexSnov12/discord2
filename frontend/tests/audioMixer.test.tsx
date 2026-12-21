import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { cleanBrowserDevices, nativeDeviceOptions, resolveSavedDevice } from '../src/utils/audioDevices.js';
import { micNeedsProcessor, setMicLevelSource } from '../src/utils/micProcessor.js';
import { getListeningPrefs, resetListeningPrefsCache } from '../src/utils/listeningPrefs.js';
import { MixerMenu } from '../src/components/MixerMenu.js';
import { MicLevelMeter } from '../src/components/AudioMixerPanel.js';

beforeEach(() => {
  localStorage.clear();
  resetListeningPrefsCache();
  setMicLevelSource(null);
});

const dev = (deviceId: string, kind: MediaDeviceKind, label: string, groupId = 'g') => ({ deviceId, kind, label, groupId });

describe('lista de dispositivos', () => {
  it('quita los alias de Chrome, filtra por tipo y elimina duplicados del mismo aparato', () => {
    const list = cleanBrowserDevices(
      [
        dev('default', 'audioinput', 'Predeterminado - Micro USB', 'g1'),
        dev('communications', 'audioinput', 'Comunicaciones - Micro USB', 'g1'),
        dev('a', 'audioinput', 'Micro USB', 'g1'),
        dev('a2', 'audioinput', 'Micro USB', 'g1'),
        dev('b', 'audioinput', 'Webcam', 'g2'),
        dev('o', 'audiooutput', 'Altavoces', 'g3'),
      ],
      'audioinput',
      'Micrófono',
    );
    expect(list).toEqual([
      { id: 'a', label: 'Micro USB' },
      { id: 'b', label: 'Webcam' },
    ]);
  });

  it('sin permiso de micro pone nombres legibles en vez de etiquetas vacías', () => {
    const list = cleanBrowserDevices([dev('x', 'audioinput', ''), dev('y', 'audioinput', '')], 'audioinput', 'Micrófono');
    expect(list.map((d) => d.label)).toEqual(['Micrófono 1', 'Micrófono 2']);
  });

  it('marca el predeterminado del motor nativo y no repite ids', () => {
    expect(
      nativeDeviceOptions([
        { id: 'pw:alsa_output.usb', name: 'Auriculares USB', is_default: true },
        { id: 'pw:alsa_output.usb', name: 'Auriculares USB' },
        { id: 'pw:alsa_output.hdmi', name: 'Monitor HDMI' },
      ]),
    ).toEqual([
      { id: 'pw:alsa_output.usb', label: 'Auriculares USB (predeterminado)' },
      { id: 'pw:alsa_output.hdmi', label: 'Monitor HDMI' },
    ]);
  });

  it('un id guardado que ya no existe vuelve al predeterminado; si la lista falla, se conserva', () => {
    const options = [{ id: 'pw:usb', label: 'USB' }];
    expect(resolveSavedDevice('pw:usb', options)).toBe('pw:usb');
    expect(resolveSavedDevice('sysdefault:CARD=PCH', options)).toBe('');
    expect(resolveSavedDevice('', options)).toBe('');
    expect(resolveSavedDevice('pw:usb', [])).toBe('pw:usb');
  });
});

describe('micrófono', () => {
  it('solo procesa la pista con supresión de ruido o ganancia distinta del 100 %', () => {
    expect(micNeedsProcessor(false, 1)).toBe(false);
    expect(micNeedsProcessor(true, 1)).toBe(true);
    expect(micNeedsProcessor(false, 1.5)).toBe(true);
    expect(micNeedsProcessor(false, 0.5)).toBe(true);
  });

  it('el medidor muestra el nivel en dB cuando hay fuente y avisa cerca de saturar', async () => {
    const { rerender } = render(<MicLevelMeter />);
    expect(screen.getByText(/El medidor se activa/)).toBeInTheDocument();

    await act(async () => setMicLevelSource(() => 0.1));
    rerender(<MicLevelMeter />);
    const meter = await screen.findByRole('meter', { name: 'Nivel de tu micrófono' });
    expect(meter).toHaveAttribute('aria-valuetext', '-20 dB');
    expect(meter).not.toHaveClass('is-hot');

    await act(async () => setMicLevelSource(() => 0.95));
    expect(await screen.findByRole('meter')).toHaveClass('is-hot');
  });

  it('en Windows deja de consultar el nivel al minimizar y lo reanuda al restaurar', async () => {
    let visibility!: (payload: { visible: boolean }) => void;
    vi.stubGlobal('discord2Desktop', {
      isDesktop: true,
      platform: 'win32',
      onWindowVisibility: (cb: typeof visibility) => { visibility = cb; return () => undefined; },
    });
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    const source = vi.fn(() => 0.1);
    setMicLevelSource(source);
    render(<MicLevelMeter />);
    await act(async () => vi.advanceTimersByTimeAsync(160));
    expect(source.mock.calls.length).toBeGreaterThan(1);
    act(() => visibility({ visible: false }));
    const previousCalls = source.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(source).toHaveBeenCalledTimes(previousCalls);
    await act(async () => visibility({ visible: true }));
    expect(source).toHaveBeenCalledTimes(previousCalls + 1);
  });
});

describe('mezcla rápida en la barra de llamada', () => {
  it('abre el panel, mueve un fader y se cierra con Escape devolviendo el foco', () => {
    render(<MixerMenu />);
    const trigger = screen.getByRole('button', { name: 'Mezcla de audio' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('slider', { name: 'Transmisiones' }), { target: { value: '0.4' } });
    expect(getListeningPrefs().streamMaster).toBe(0.4);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('se cierra al pulsar fuera', () => {
    render(<MixerMenu />);
    fireEvent.click(screen.getByRole('button', { name: 'Mezcla de audio' }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
