/**
 * Reading media from the clipboard: a `paste` event (Ctrl+V) or the async Clipboard API
 * (`navigator.clipboard.read`, for a "Pegar" button). Shared by the chat and the sticker creator.
 */

/** Image types a sticker can be made from directly. */
export const STICKER_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

const extensionFor = (type: string) =>
  type
    .split('/')[1]
    ?.replace('jpeg', 'jpg')
    .replace(/[^a-z0-9]/gi, '') || 'bin';

/** The first pasted file whose MIME type passes `accept`, or null. */
export function pastedFile(data: DataTransfer | null | undefined, accept: (type: string) => boolean): File | null {
  if (!data) return null;
  for (const item of Array.from(data.items ?? [])) {
    if ((item.kind === 'file' || !item.kind) && accept(item.type)) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  for (const file of Array.from(data.files ?? [])) if (accept(file.type)) return file;
  return null;
}

/** A web address copied as text (not the image itself), or null. */
export function pastedUrl(text: string | null | undefined): string | null {
  const first = (text ?? '').trim().split(/\s+/)[0] ?? '';
  return /^https?:\/\/\S+$/i.test(first) ? first : null;
}

/** Whether this browser lets a button read images from the clipboard. */
export function canReadClipboard(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.read === 'function';
}

export type ClipboardRead = { kind: 'file'; file: File } | { kind: 'url'; url: string } | { kind: 'empty' };

/**
 * Reads the clipboard with the async API. Resolves with the first file `accept`ed, else a copied
 * URL, else empty; rejects when the browser refuses (no permission, not supported).
 */
export async function readClipboard(accept: (type: string) => boolean): Promise<ClipboardRead> {
  const items = await navigator.clipboard.read();
  let text: string | null = null;
  for (const item of items) {
    const type = item.types.find(accept);
    if (type) {
      const blob = await item.getType(type);
      return { kind: 'file', file: new File([blob], `portapapeles.${extensionFor(type)}`, { type }) };
    }
    if (text === null && item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
  }
  const url = pastedUrl(text);
  return url ? { kind: 'url', url } : { kind: 'empty' };
}

/** True when a keyboard paste is meant for a text field, not for the page. */
export function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    return !['button', 'checkbox', 'radio', 'range', 'file', 'submit', 'reset', 'color', 'image'].includes(target.type);
  }
  return false;
}

/** True for a GIF with more than one frame (counts its graphic control blocks). */
export async function isAnimatedGif(file: Blob): Promise<boolean> {
  if (file.type !== 'image/gif') return false;
  const head = await new Promise<ArrayBuffer | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => resolve(null);
    reader.readAsArrayBuffer(file.slice(0, 2 * 1024 * 1024));
  });
  if (!head) return false;
  const bytes = new Uint8Array(head);
  let frames = 0;
  for (let i = 0; i < bytes.length - 3; i++) {
    if (bytes[i] === 0x21 && bytes[i + 1] === 0xf9 && bytes[i + 2] === 0x04 && ++frames > 1) return true;
  }
  return false;
}

/** Whether this browser lets the page put an image on the clipboard. */
export function canWriteImageToClipboard(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  );
}

/** Re-encodes any image the browser can decode (WebP, JPEG, GIF's first frame…) as PNG. */
export async function imageBlobAsPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas');
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('PNG encoding failed'))), 'image/png'),
    );
  } finally {
    bitmap.close?.();
  }
}

/**
 * Copies the image at `url` to the clipboard as PNG (the type every clipboard accepts). The
 * item gets a promise, so the copy stays tied to the click that asked for it (Safari, Chromium).
 */
export async function copyImageToClipboard(url: string): Promise<void> {
  if (!canWriteImageToClipboard()) throw new Error('Clipboard images are not supported');
  const png = fetch(url, { credentials: 'same-origin' }).then(async (res) => {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return imageBlobAsPng(await res.blob());
  });
  // If the clipboard refuses first, nobody else waits on `png`: keep its failure handled.
  png.catch(() => undefined);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}
