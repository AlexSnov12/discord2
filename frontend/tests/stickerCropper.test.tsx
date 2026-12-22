import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { StickerCropper } from '../src/components/StickerCropper.js';
import { StickerStudioCreate } from '../src/components/StickerStudioCreate.js';
import { StickerStudioVideo } from '../src/components/StickerStudioVideo.js';
import * as stickerImage from '../src/utils/stickerImage.js';
import { DEFAULT_FIT, drawFitted } from '../src/utils/stickerImage.js';

vi.mock('../src/utils/stickerImage.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/utils/stickerImage.js')>();
  return {
    ...real,
    // jsdom does not decode images: a 400×200 "photo" stands in.
    loadImageFile: vi.fn(async () => ({ img: {} as HTMLImageElement, url: 'blob:foto', width: 400, height: 200 })),
    renderStickerBlob: vi.fn(async () => new Blob(['webp'], { type: 'image/webp' })),
  };
});

// jsdom has no PointerEvent: a MouseEvent with a pointerId is enough for React's handlers.
class FakePointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

/** The image box is laid out at 400×200 px, from the page's top-left corner. */
const BOX = { left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200, x: 0, y: 0, toJSON: () => ({}) };

beforeEach(() => {
  (window as { PointerEvent?: unknown }).PointerEvent = FakePointerEvent;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(BOX as DOMRect);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { PointerEvent?: unknown }).PointerEvent;
});

const box = () => screen.getByTestId('cropper-box');
function drag(from: Element, a: [number, number], b: [number, number], shiftKey = false) {
  fireEvent.pointerDown(from, { clientX: a[0], clientY: a[1], button: 0, pointerId: 1 });
  fireEvent.pointerMove(box(), { clientX: b[0], clientY: b[1], pointerId: 1, shiftKey });
  fireEvent.pointerUp(box(), { clientX: b[0], clientY: b[1], pointerId: 1, shiftKey });
}

describe('StickerCropper', () => {
  const setup = (initial: stickerImage.CropRect | null = null) => {
    const onUse = vi.fn();
    const onCancel = vi.fn();
    render(<StickerCropper src="blob:foto" alt="Foto" initial={initial} onUse={onUse} onCancel={onCancel} />);
    return { onUse, onCancel };
  };

  it('draws a square selection by default and uses it', () => {
    const { onUse } = setup();
    expect(screen.queryByText('¿Está bien?')).toBeNull();
    drag(box(), [100, 50], [200, 180]);
    expect(screen.getByText('¿Está bien?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    // 100 px wide and tall on a 400×200 box.
    expect(onUse).toHaveBeenCalledWith({ x: 0.25, y: 0.25, w: 0.25, h: 0.5 });
  });

  it('selects freely with Shift or the «Libre» option, also dragging up and left', () => {
    const { onUse } = setup();
    drag(box(), [300, 150], [100, 20], true);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(onUse).toHaveBeenLastCalledWith({ x: 0.25, y: 0.1, w: 0.5, h: 0.65 });

    fireEvent.click(screen.getByRole('button', { name: 'Libre' }));
    drag(box(), [0, 0], [400, 100]);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(onUse).toHaveBeenLastCalledWith({ x: 0, y: 0, w: 1, h: 0.5 });
  });

  it('moves the selection inside the image and resizes it by a corner', () => {
    const { onUse } = setup({ x: 0.25, y: 0.25, w: 0.25, h: 0.5 });
    // Move 500 px right: it stops at the edge.
    drag(screen.getByTestId('cropper-frame'), [150, 100], [650, 100]);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(onUse).toHaveBeenLastCalledWith({ x: 0.75, y: 0.25, w: 0.25, h: 0.5 });
    // Pull the top-left corner up and left: the bottom-right one stays put.
    drag(screen.getByTestId('cropper-handle-nw'), [300, 50], [250, 0]);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(onUse).toHaveBeenLastCalledWith({ x: 0.625, y: 0, w: 0.375, h: 0.75 });
  });

  it('«Reintentar» goes back to selecting; a tiny drag is ignored', () => {
    setup();
    drag(box(), [10, 10], [90, 90]);
    fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(screen.queryByText('¿Está bien?')).toBeNull();
    expect(screen.getByText(/Arrastra sobre la zona/)).toBeTruthy();
    drag(box(), [10, 10], [14, 14]);
    expect(screen.queryByText('¿Está bien?')).toBeNull();
  });

  it('Escape cancels', () => {
    const { onCancel, onUse } = setup();
    drag(box(), [10, 10], [90, 90]);
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Recortar el sticker' }), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
  });
});

describe('drawFitted with a crop', () => {
  const ctx = () =>
    ({ clearRect: vi.fn(), drawImage: vi.fn() }) as unknown as CanvasRenderingContext2D & { drawImage: ReturnType<typeof vi.fn> };

  it('fills the square with a square crop', () => {
    const c = ctx();
    drawFitted(c, {} as CanvasImageSource, 200, 100, 100, { ...DEFAULT_FIT, crop: { x: 0.5, y: 0, w: 0.5, h: 1 } });
    expect(c.drawImage).toHaveBeenCalledWith({}, 100, 0, 100, 100, 0, 0, 100, 100);
  });

  it('centres a free crop with transparent bars', () => {
    const c = ctx();
    drawFitted(c, {} as CanvasImageSource, 200, 100, 100, { ...DEFAULT_FIT, crop: { x: 0, y: 0, w: 1, h: 1 } });
    expect(c.drawImage).toHaveBeenCalledWith({}, 0, 0, 200, 100, 0, 25, 100, 50);
  });
});

describe('Crear: the crop reaches the saved sticker', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:foto');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(api, 'getVideoStickerStatus').mockResolvedValue({ available: false, maxSec: 10, maxUploadBytes: 1 });
  });

  it('crops, uses it and saves the cropped image', async () => {
    vi.spyOn(api, 'createPersonalSticker').mockResolvedValue({ id: 'n1', name: 'foto', animated: false, hasSound: false, soundMs: null });
    render(<StickerStudioCreate onCreated={vi.fn()} onAddToPack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Elegir imagen'), {
      target: { files: [new File(['x'], 'foto.png', { type: 'image/png' })] },
    });
    expect(await screen.findByText(/Se usa el centro de la imagen/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Recortar/ }));
    drag(box(), [200, 0], [400, 200]);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Se usa la zona que recortaste.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Guardar sticker/ }));
    await waitFor(() => expect(stickerImage.renderStickerBlob).toHaveBeenCalled());
    const fit = vi.mocked(stickerImage.renderStickerBlob).mock.calls.at(-1)![3];
    expect(fit).toMatchObject({ mode: 'cover', crop: { x: 0.5, y: 0, w: 0.5, h: 1 } });
  });

  it('keeps «Encajar»', async () => {
    render(<StickerStudioCreate onCreated={vi.fn()} onAddToPack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Elegir imagen'), {
      target: { files: [new File(['x'], 'foto.png', { type: 'image/png' })] },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Encajar' }));
    expect(screen.getByText(/Se ve la imagen entera/)).toBeTruthy();
  });
});

describe('Vídeo: the crop goes to the conversion', () => {
  it('crops a GIF and sends the crop to the server', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:gif');
    URL.revokeObjectURL = vi.fn();
    const convert = vi
      .spyOn(api, 'convertVideoToSticker')
      .mockResolvedValue({ image: '', sound: null, durationMs: 1000, width: 1, height: 1 });
    render(
      <StickerStudioVideo
        mode="video"
        maxSec={10}
        maxUploadBytes={1e8}
        initialFile={new File(['GIF89a'], 'a.gif', { type: 'image/gif' })}
        onClip={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Recortar/ }));
    drag(box(), [0, 0], [100, 100]);
    fireEvent.click(screen.getByRole('button', { name: /Usar/ }));
    expect(screen.getByRole('button', { name: /Quitar recorte/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Convertir en sticker/ }));
    await waitFor(() => expect(convert).toHaveBeenCalled());
    expect(convert.mock.calls[0]![3]).toEqual({ x: 0, y: 0, w: 0.25, h: 0.5 });
  });
});
