import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api, ApiError } from '../src/api/client.js';
import { StickerStudioCreate } from '../src/components/StickerStudioCreate.js';
import { videoErrorMessage } from '../src/components/StickerStudioVideo.js';

const b64 = (s: string) => btoa(s);
const CLIP = { image: b64('RIFFxxxxWEBP'), sound: b64('OggS'), durationMs: 10000, width: 512, height: 288 };

describe('Crear sticker desde un vídeo', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:video');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => vi.restoreAllMocks());

  const open = async (available = true) => {
    vi.spyOn(api, 'getVideoStickerStatus').mockResolvedValue({ available, maxSec: 10, maxUploadBytes: 25 * 1024 * 1024 });
    render(<StickerStudioCreate onCreated={vi.fn()} onAddToPack={vi.fn()} />);
    if (available) await screen.findByRole('button', { name: /Vídeo/ });
  };

  it('offers video and link only when the server can convert', async () => {
    await open(false);
    await waitFor(() => expect(api.getVideoStickerStatus).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Vídeo/ })).toBeNull();
    expect(screen.getByLabelText('Elegir imagen')).toBeTruthy();
  });

  it('converts a stretch of an uploaded video and saves it with its sound', async () => {
    const convert = vi.spyOn(api, 'convertVideoToSticker').mockResolvedValue(CLIP);
    const create = vi.spyOn(api, 'createPersonalSticker').mockResolvedValue({ id: 'v1', name: 'gol', animated: true, hasSound: false, soundMs: null });
    const sound = vi.spyOn(api, 'putStickerSound').mockResolvedValue({ soundMs: 10000 });
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Vídeo/ }));
    const file = new File(['v'], 'gol.mp4', { type: 'video/mp4' });
    fireEvent.change(screen.getByLabelText('Elegir vídeo'), { target: { files: [file] } });
    const video = screen.getByLabelText('Vista previa del vídeo') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { value: 25, configurable: true });
    fireEvent.loadedMetadata(video);
    // a 25 s video: the stretch starts as the first 10 s and cannot grow past 10 s
    expect((screen.getByLabelText('Fin en segundos') as HTMLInputElement).value).toBe('10');
    fireEvent.change(screen.getByLabelText('Inicio en segundos'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Fin en segundos'), { target: { value: '30' } });
    // past the end of the video it stops there, and the start follows to keep at most 10 s
    expect((screen.getByLabelText('Fin en segundos') as HTMLInputElement).value).toBe('25');
    expect((screen.getByLabelText('Inicio en segundos') as HTMLInputElement).value).toBe('15');

    fireEvent.click(screen.getByRole('button', { name: /Convertir en sticker/ }));
    await waitFor(() => expect(convert).toHaveBeenCalledWith(file, 15, 25, null));
    expect(await screen.findByText(/sacado del vídeo \(10\.0 s, con su sonido\)/)).toBeTruthy();
    expect((screen.getByLabelText('Nombre del sticker') as HTMLInputElement).value).toBe('gol');

    fireEvent.click(screen.getByRole('button', { name: /Guardar sticker/ }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const [image, name] = create.mock.calls[0]!;
    expect((image as File).name).toBe('video.webp');
    expect(name).toBe('gol');
    await waitFor(() => expect(sound).toHaveBeenCalledWith('v1', expect.any(File)));
    expect(await screen.findByText('Sticker creado')).toBeTruthy();
  });

  it('finds a video with the playlist search, previews the stretch and converts it', async () => {
    vi.spyOn(api, 'searchMedia').mockResolvedValue([
      { id: 'abc', title: 'Gol histórico', url: 'https://www.youtube.com/watch?v=abcdefghijk', channel: 'Fútbol', durationSec: 120, thumbnail: null },
    ]);
    const convert = vi.spyOn(api, 'convertLinkToSticker').mockResolvedValue({ ...CLIP, sound: null, durationMs: 4000 });
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Enlace/ }));
    fireEvent.change(screen.getByLabelText('Buscar vídeo o pegar enlace'), { target: { value: 'gol historico' } });
    fireEvent.click(screen.getByRole('button', { name: /Buscar/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Elegir/ }));
    fireEvent.change(screen.getByLabelText('Inicio en segundos'), { target: { value: '61' } });
    fireEvent.change(screen.getByLabelText('Fin en segundos'), { target: { value: '65' } });
    const frame = screen.getByTitle('Vista previa del tramo') as HTMLIFrameElement;
    expect(frame.src).toContain('/embed/abcdefghijk?start=61&end=65');
    fireEvent.click(screen.getByRole('button', { name: /Convertir en sticker/ }));
    await waitFor(() => expect(convert).toHaveBeenCalledWith('https://www.youtube.com/watch?v=abcdefghijk', 61, 65));
    expect(await screen.findByText(/4\.0 s, sin sonido/)).toBeTruthy();
  });

  it('accepts a pasted link and explains a busy server', async () => {
    vi.spyOn(api, 'convertLinkToSticker').mockRejectedValue(new ApiError('busy', 429));
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Enlace/ }));
    fireEvent.change(screen.getByLabelText('Buscar vídeo o pegar enlace'), { target: { value: 'https://vimeo.com/123' } });
    fireEvent.click(screen.getByRole('button', { name: /Buscar/ }));
    expect(screen.getByText(/Sin vista previa para este sitio/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Convertir en sticker/ }));
    expect(await screen.findByText(/convirtiendo otros vídeos/)).toBeTruthy();
  });

  it('translates the server errors', () => {
    expect(videoErrorMessage(new ApiError('The stretch must last at most 10 s', 400), 10)).toBe('El tramo debe durar como máximo 10 s.');
    expect(videoErrorMessage(new ApiError('The video is too large', 413), 10)).toBe('El vídeo pesa demasiado.');
    expect(videoErrorMessage(new ApiError('x', 504), 10)).toMatch(/tardó demasiado/);
  });
});
