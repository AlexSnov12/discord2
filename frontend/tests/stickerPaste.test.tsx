import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { api } from '../src/api/client.js';
import { StickerStudioCreate } from '../src/components/StickerStudioCreate.js';
import { isAnimatedGif, isTextTarget, pastedFile, pastedUrl } from '../src/utils/clipboardMedia.js';

/** Minimal animated WebP header (VP8X with the animation flag): saved as is, no canvas needed. */
function animatedWebp(size = 512): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(new ArrayBuffer(40));
  const put = (at: number, s: string) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  put(0, 'RIFF');
  put(8, 'WEBP');
  put(12, 'VP8X');
  b[20] = 0x02;
  for (const at of [24, 27]) {
    b[at] = (size - 1) & 0xff;
    b[at + 1] = ((size - 1) >> 8) & 0xff;
  }
  return b;
}

/** A GIF with `frames` graphic control blocks. */
function gif(frames: number): File {
  const parts = [new TextEncoder().encode('GIF89a')];
  for (let i = 0; i < frames; i++) parts.push(new Uint8Array([0x21, 0xf9, 0x04, 0, 0, 0, 0, 0]));
  return new File(parts, 'anim.gif', { type: 'image/gif' });
}

const webpFile = () => new File([animatedWebp()], 'pegado.webp', { type: 'image/webp' });

/** A clipboardData-like object for `fireEvent.paste`. */
function clip(file: File | null, text = '') {
  return {
    items: file ? [{ kind: 'file', type: file.type, getAsFile: () => file }] : [],
    files: file ? [file] : [],
    getData: (t: string) => (t === 'text/plain' ? text : ''),
  };
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

describe('Crear: pegar la imagen del portapapeles', () => {
  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:pegado');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(api, 'getVideoStickerStatus').mockResolvedValue({ available: false, maxSec: 10, maxUploadBytes: 1 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });

  const renderCreate = () => render(<StickerStudioCreate onCreated={vi.fn()} onAddToPack={vi.fn()} />);

  it('loads an image pasted with Ctrl+V', async () => {
    renderCreate();
    fireEvent.paste(document.body, { clipboardData: clip(webpFile()) });
    expect(await screen.findByText(/se guarda tal cual/)).toBeTruthy();
  });

  it('leaves pastes into a text field alone', async () => {
    renderCreate();
    const field = document.createElement('input');
    document.body.appendChild(field);
    fireEvent.paste(field, { clipboardData: clip(webpFile()) });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/se guarda tal cual/)).toBeNull();
    field.remove();
  });

  it('says to copy the image itself when a link was copied', async () => {
    renderCreate();
    fireEvent.paste(document.body, { clipboardData: clip(null, 'https://example.com/gato.png') });
    expect((await screen.findByRole('status')).textContent).toMatch(/Has copiado un enlace, no la imagen/);
  });

  it('hides the paste button when the browser cannot read the clipboard', () => {
    setClipboard({});
    renderCreate();
    expect(screen.queryByRole('button', { name: /Pegar del portapapeles/ })).toBeNull();
    expect(screen.getByText(/pégala con Ctrl\+V/)).toBeTruthy();
  });

  it('explains when the browser refuses to read the clipboard', async () => {
    setClipboard({ read: vi.fn().mockRejectedValue(new DOMException('no', 'NotAllowedError')) });
    renderCreate();
    fireEvent.click(screen.getByRole('button', { name: /Pegar del portapapeles/ }));
    expect((await screen.findByRole('status')).textContent).toMatch(/no dejó leer el portapapeles/);
  });

  it('pastes from the button', async () => {
    const blob = new Blob([animatedWebp()], { type: 'image/webp' });
    setClipboard({ read: vi.fn().mockResolvedValue([{ types: ['image/webp'], getType: async () => blob }]) });
    renderCreate();
    fireEvent.click(screen.getByRole('button', { name: /Pegar del portapapeles/ }));
    expect(await screen.findByText(/se guarda tal cual/)).toBeTruthy();
  });

  it('sends a pasted animated GIF or video to the «Vídeo» step when the server converts video', async () => {
    vi.mocked(api.getVideoStickerStatus).mockResolvedValue({ available: true, maxSec: 10, maxUploadBytes: 1e8 });
    renderCreate();
    await screen.findByRole('group', { name: 'De dónde sale el sticker' });
    fireEvent.paste(document.body, { clipboardData: clip(gif(3)) });
    expect(await screen.findByAltText('Vista previa del GIF')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Vídeo/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('says so when a video is pasted and the server cannot convert it', async () => {
    renderCreate();
    fireEvent.paste(document.body, { clipboardData: clip(new File(['x'], 'clip.mp4', { type: 'video/mp4' })) });
    expect((await screen.findByRole('status')).textContent).toMatch(/no convierte vídeos/);
  });
});

describe('clipboardMedia', () => {
  it('picks the first accepted file', () => {
    const png = new File(['x'], 'a.png', { type: 'image/png' });
    const data = clip(png) as unknown as DataTransfer;
    expect(pastedFile(data, (t) => t.startsWith('image/'))).toBe(png);
    expect(pastedFile(data, (t) => t.startsWith('video/'))).toBeNull();
    expect(pastedFile(null, () => true)).toBeNull();
  });

  it('recognises copied links', () => {
    expect(pastedUrl('  https://example.com/a.gif ')).toBe('https://example.com/a.gif');
    expect(pastedUrl('hola https://example.com')).toBeNull();
    expect(pastedUrl(undefined)).toBeNull();
  });

  it('tells text fields apart', () => {
    expect(isTextTarget(document.createElement('textarea'))).toBe(true);
    expect(isTextTarget(document.createElement('input'))).toBe(true);
    const range = document.createElement('input');
    range.type = 'range';
    expect(isTextTarget(range)).toBe(false);
    expect(isTextTarget(document.body)).toBe(false);
  });

  it('detects animated GIFs', async () => {
    expect(await isAnimatedGif(gif(1))).toBe(false);
    expect(await isAnimatedGif(gif(2))).toBe(true);
    expect(await isAnimatedGif(webpFile())).toBe(false);
  });
});
