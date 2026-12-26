import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, type RingSoundStatus } from '../src/api/client.js';
import { IncomingCallBanner, RING_CALL_MS } from '../src/components/IncomingCallBanner.js';
import { RingSoundPanel } from '../src/components/RingSoundPanel.js';

const DEFAULT: RingSoundStatus = {
  custom: null,
  url: '/api/media/ring?v=0123456789abcdef',
  maxBytes: 5 * 1024 * 1024,
  maxSeconds: 60,
  callSeconds: 45,
};
const CUSTOM: RingSoundStatus = {
  ...DEFAULT,
  custom: { name: 'mi-tono.wav', mime: 'audio/wav', size: 300_000, durationMs: 2500, uploadedAt: 1 },
  url: '/api/media/ring?v=cabcdefabcdefabcd',
};

let play: ReturnType<typeof vi.fn>;
let pause: ReturnType<typeof vi.fn>;
beforeEach(() => {
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play as never);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pause as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const fileInput = () => document.querySelector<HTMLInputElement>('.ring-sound input[type="file"]')!;

describe('RingSoundPanel («Servidor»: sonido de «Llamar a todos»)', () => {
  it('shows the default sound and uploads a new one', async () => {
    vi.spyOn(api, 'getRingSound').mockResolvedValue(DEFAULT);
    const upload = vi.spyOn(api, 'uploadRingSound').mockResolvedValue(CUSTOM);
    render(<RingSoundPanel />);
    expect(await screen.findByText('Sonido por defecto')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /volver al sonido por defecto/i })).toBeNull();
    expect(fileInput().accept).toContain('.wav');

    const file = new File([new Uint8Array(10)], 'mi-tono.wav', { type: 'audio/wav' });
    fireEvent.change(fileInput(), { target: { files: [file] } });
    await waitFor(() => expect(upload).toHaveBeenCalledWith(file));
    expect(await screen.findByText('mi-tono.wav')).toBeInTheDocument();
    expect(screen.getByText(/2,5 s/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/próxima llamada/);
    expect(document.querySelector('.ring-sound audio')!.getAttribute('src')).toBe(CUSTOM.url);
  });

  it('goes back to the default sound', async () => {
    vi.spyOn(api, 'getRingSound').mockResolvedValue(CUSTOM);
    const reset = vi.spyOn(api, 'resetRingSound').mockResolvedValue(DEFAULT);
    render(<RingSoundPanel />);
    fireEvent.click(await screen.findByRole('button', { name: /volver al sonido por defecto/i }));
    await waitFor(() => expect(reset).toHaveBeenCalled());
    expect(await screen.findByText('Sonido por defecto')).toBeInTheDocument();
  });

  it('refuses a file over the limit before sending it, and shows what the server refuses', async () => {
    vi.spyOn(api, 'getRingSound').mockResolvedValue(DEFAULT);
    const upload = vi.spyOn(api, 'uploadRingSound').mockRejectedValue(new Error('No es un audio válido.'));
    render(<RingSoundPanel />);
    await screen.findByText('Sonido por defecto');

    const big = new File([new Uint8Array(DEFAULT.maxBytes + 1)], 'enorme.mp3');
    fireEvent.change(fileInput(), { target: { files: [big] } });
    expect(screen.getByRole('alert')).toHaveTextContent(/más de 5,0 MB/);
    expect(upload).not.toHaveBeenCalled();

    fireEvent.change(fileInput(), { target: { files: [new File(['<html>'], 'falso.mp3')] } });
    expect(await screen.findByText('No es un audio válido.')).toBeInTheDocument();
  });

  it('plays a preview of the current sound', async () => {
    vi.spyOn(api, 'getRingSound').mockResolvedValue(DEFAULT);
    render(<RingSoundPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Escuchar el sonido' }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Parar la escucha' }));
    expect(pause).toHaveBeenCalled();
  });
});

describe('IncomingCallBanner: the ring loops for the length of the call', () => {
  const ring = { ringId: 1, channelId: 2, channelName: 'Sala', fromUsername: 'Ana', audioUrl: CUSTOM.url };

  it('loops the server sound and silences it when the call is over, keeping the banner', () => {
    vi.useFakeTimers();
    render(<IncomingCallBanner ring={ring} onAccept={() => undefined} onDismiss={() => undefined} />);
    const audio = document.querySelector('audio')!;
    expect(audio.loop).toBe(true);
    expect(audio.getAttribute('src')).toBe(CUSTOM.url);
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(RING_CALL_MS - 1));
    expect(pause).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(pause).toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('stops at once when the banner goes away', () => {
    vi.useFakeTimers();
    const { unmount } = render(<IncomingCallBanner ring={ring} onAccept={() => undefined} onDismiss={() => undefined} />);
    unmount();
    expect(pause).toHaveBeenCalled();
    pause.mockClear();
    act(() => vi.advanceTimersByTime(RING_CALL_MS));
    expect(pause).not.toHaveBeenCalled();
  });
});
