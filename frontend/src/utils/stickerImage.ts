/** Sticker image preparation in the browser: fit/crop to a square and encode as WebP. */

export const STICKER_SIZE = 512;

export interface FitOptions {
  /** `cover` crops to fill the square; `contain` fits the whole image with transparent bars. */
  mode: 'cover' | 'contain';
  /** Zoom factor for `cover` (1 = just fills the square). */
  zoom: number;
  /** Pan inside the crop, -1..1: positive shows more of the right/bottom (only when zoomed or not square). */
  offsetX: number;
  offsetY: number;
}

export const DEFAULT_FIT: FitOptions = { mode: 'cover', zoom: 1, offsetX: 0, offsetY: 0 };

/** Draws `source` (w x h) into a square canvas context of `size` px according to `fit`. */
export function drawFitted(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  w: number,
  h: number,
  size: number,
  fit: FitOptions,
): void {
  ctx.clearRect(0, 0, size, size);
  if (w <= 0 || h <= 0) return;
  if (fit.mode === 'contain') {
    const scale = Math.min(size / w, size / h);
    const dw = w * scale;
    const dh = h * scale;
    ctx.drawImage(source, (size - dw) / 2, (size - dh) / 2, dw, dh);
    return;
  }
  const scale = Math.max(size / w, size / h) * Math.max(1, fit.zoom);
  const dw = w * scale;
  const dh = h * scale;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  const x = (size - dw) / 2 - clamp(fit.offsetX) * ((dw - size) / 2);
  const y = (size - dh) / 2 - clamp(fit.offsetY) * ((dh - size) / 2);
  ctx.drawImage(source, x, y, dw, dh);
}

/** Encodes the fitted image as a 512x512 WebP, lowering quality until it fits `maxBytes`. */
export async function renderStickerBlob(
  source: CanvasImageSource,
  w: number,
  h: number,
  fit: FitOptions,
  maxBytes: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = STICKER_SIZE;
  canvas.height = STICKER_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Tu navegador no puede procesar imágenes');
  drawFitted(ctx, source, w, h, STICKER_SIZE, fit);
  for (const quality of [0.92, 0.8, 0.65, 0.5, 0.35]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
    if (!blob) throw new Error('No se pudo generar la imagen');
    if (blob.type !== 'image/webp') throw new Error('Tu navegador no puede guardar imágenes WebP');
    if (blob.size <= maxBytes) return blob;
  }
  throw new Error('La imagen resultante es demasiado grande');
}

export const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const MAX_SOURCE_BYTES = 15 * 1024 * 1024;

export interface LoadedImage {
  img: HTMLImageElement;
  url: string;
  width: number;
  height: number;
}

/** Decodes a user-chosen image (GIFs show their first frame). Revoke `url` when done. */
export function loadImageFile(file: File): Promise<LoadedImage> {
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    return Promise.reject(new Error('Elige una imagen PNG, JPG, WebP o GIF'));
  }
  if (file.size > MAX_SOURCE_BYTES) return Promise.reject(new Error('La imagen es demasiado grande (máx. 15 MB)'));
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ img, url, width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo leer la imagen'));
    };
    img.src = url;
  });
}
