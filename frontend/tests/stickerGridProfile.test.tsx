import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { preloadStickers, resetStickerPacksCache, StickerPicker, StickerThumb } from '../src/components/StickerPicker.js';
import { PasswordChangeForm } from '../src/components/PasswordChangeForm.js';
import { api } from '../src/api/client.js';
import { useRoomStore } from '../src/state/useRoomStore.js';
import { resetStickerGridSize, STICKER_GRID_STORAGE_KEY, stickerGridStorageKey } from '../src/utils/stickerGridSize.js';
import { resetStickerFavorites } from '../src/utils/stickerFavorites.js';
import type { StickerPack, User } from '../src/types/discord.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const packs: StickerPack[] = [
  {
    id: 'p1', name: 'Gatitos', author: null, userId: 1, username: 'ana', createdAt: 1,
    stickers: [{ id: 'aaaaaaaa-0001', animated: false, hasSound: false, soundMs: null }],
  },
];
const ana: User = { id: 1, username: 'ana', role: 'member' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sticker grid size', () => {
  beforeEach(() => {
    window.localStorage.removeItem(STICKER_GRID_STORAGE_KEY);
    window.localStorage.removeItem(stickerGridStorageKey('popover'));
    window.localStorage.removeItem(stickerGridStorageKey('bar'));
    resetStickerGridSize();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(url === '/api/stickers' ? json({ packs }) : json({ ids: [], stickers: [] }))));
  });

  it('switches between small, 2 per row and 1 per row, and remembers the choice', async () => {
    const { unmount } = render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    const dialog = await screen.findByRole('dialog', { name: 'Stickers' });
    expect(dialog).toHaveAttribute('data-grid', 'normal');
    expect(screen.getByRole('group', { name: 'Tamaño de los stickers' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pequeños' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Medianos (2 por fila)' }));
    expect(dialog).toHaveAttribute('data-grid', 'medium');
    fireEvent.click(screen.getByRole('button', { name: 'Grandes (1 por fila)' }));
    expect(dialog).toHaveAttribute('data-grid', 'large');
    expect(screen.getByRole('button', { name: 'Grandes (1 por fila)' })).toHaveAttribute('aria-pressed', 'true');
    expect(window.localStorage.getItem(stickerGridStorageKey('popover'))).toBe('large');
    unmount();

    // A fresh session (module state forgotten) reads it back from storage.
    resetStickerGridSize();
    const again = render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    expect(await screen.findByRole('dialog', { name: 'Stickers' })).toHaveAttribute('data-grid', 'large');
    again.unmount();
  });

  it('keeps a separate size for the call bar and the chat popover', async () => {
    const bar = render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} layout="bar" />);
    const barDialog = await screen.findByRole('dialog', { name: 'Stickers' });
    expect(barDialog).toHaveAttribute('data-grid', 'normal');
    // In the call bar the size counts rows.
    expect(screen.getByRole('button', { name: 'Grandes (1 por fila)' })).toHaveAttribute('title', 'Grandes (1 fila)');
    fireEvent.click(screen.getByRole('button', { name: 'Medianos (2 por fila)' }));
    expect(barDialog).toHaveAttribute('data-grid', 'medium');
    expect(window.localStorage.getItem(stickerGridStorageKey('bar'))).toBe('medium');
    bar.unmount();

    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    expect(await screen.findByRole('dialog', { name: 'Stickers' })).toHaveAttribute('data-grid', 'normal');
    expect(window.localStorage.getItem(stickerGridStorageKey('popover'))).toBeNull();
  });

  it('migrates the old shared value to both presentations', async () => {
    window.localStorage.setItem(STICKER_GRID_STORAGE_KEY, 'large');
    const pop = render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    expect(await screen.findByRole('dialog', { name: 'Stickers' })).toHaveAttribute('data-grid', 'large');
    pop.unmount();
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} layout="bar" />);
    expect(await screen.findByRole('dialog', { name: 'Stickers' })).toHaveAttribute('data-grid', 'large');
  });

  it('ignores garbage in storage', async () => {
    window.localStorage.setItem(STICKER_GRID_STORAGE_KEY, 'gigante');
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    expect(await screen.findByRole('dialog', { name: 'Stickers' })).toHaveAttribute('data-grid', 'normal');
  });
});

describe('StickerThumb still frame of animated stickers', () => {
  const animated = { id: 'cccccccc-0001', animated: true, hasSound: false, soundMs: null };

  /** Image stub that "loads" right away and decodes instantly. */
  function stubImage() {
    class FakeImage {
      naturalWidth = 512;
      naturalHeight = 512;
      decoding = 'auto';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decode = () => Promise.resolve();
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('Image', FakeImage);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 1;
    });
  }

  function stubCanvas(alpha: number) {
    const ctx = {
      drawImage: vi.fn(),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(alpha) })),
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    return ctx;
  }

  it('keeps the canvas when the first frame was drawn', async () => {
    stubImage();
    const ctx = stubCanvas(255);
    const { container } = render(<StickerThumb sticker={animated} />);
    await waitFor(() => expect(ctx.drawImage).toHaveBeenCalledTimes(1));
    expect(container.querySelector('canvas')).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('falls back to the image when the canvas stays blank (no empty cell with only the star)', async () => {
    stubImage();
    const ctx = stubCanvas(0);
    const { container } = render(<StickerThumb sticker={animated} />);
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(ctx.drawImage).toHaveBeenCalledTimes(2); // retried once before giving up
    expect(container.querySelector('img')).toHaveAttribute('src', '/api/stickers/cccccccc-0001/image');
  });

  it('returns to the existing still frame after hover without decoding it again', async () => {
    stubImage();
    const ctx = stubCanvas(255);
    const { container } = render(<StickerThumb sticker={animated} />);
    await waitFor(() => expect(ctx.drawImage).toHaveBeenCalledTimes(1));
    const thumbnail = container.querySelector('.sticker-thumb')!;
    const canvas = container.querySelector('canvas');
    fireEvent.mouseEnter(thumbnail);
    expect(container.querySelector('img')).not.toBeNull();
    fireEvent.mouseLeave(thumbnail);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('canvas')).toBe(canvas);
    expect(ctx.drawImage).toHaveBeenCalledTimes(1);
  });

  it('only mounts images and canvases inside the viewport and releases them when hidden', async () => {
    stubImage();
    const ctx = stubCanvas(255);
    let intersect!: (entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) => void;
    const observe = vi.fn();
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    const observer = vi.fn(function (cb: typeof intersect) {
      intersect = cb;
      return { observe, unobserve, disconnect };
    });
    vi.stubGlobal('IntersectionObserver', observer);
    const still = { ...animated, id: 'static', animated: false };
    const pair = (active: boolean) => <><StickerThumb sticker={animated} active={active} /><StickerThumb sticker={still} active={active} /></>;
    const { container, rerender, unmount } = render(pair(true));
    const [first, second] = container.querySelectorAll('.sticker-thumb');
    expect(observer).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img, canvas')).toBeNull();
    await act(async () => intersect([{ target: first!, isIntersecting: true }, { target: second!, isIntersecting: true }]));
    await waitFor(() => expect(ctx.drawImage).toHaveBeenCalledTimes(1));
    const canvas = container.querySelector('canvas')!;
    expect(canvas.width).toBeGreaterThan(0);
    expect(container.querySelector('img')).not.toBeNull();
    act(() => intersect([{ target: first!, isIntersecting: false }]));
    expect(container.querySelector('canvas')).toBeNull();
    expect(canvas.width).toBe(0);
    expect(container.querySelector('img')).not.toBeNull();
    rerender(pair(false));
    expect(container.querySelector('img, canvas')).toBeNull();
    rerender(pair(true));
    expect(container.querySelector('img')).not.toBeNull();
    expect(container.querySelector('canvas')).toBeNull();
    unmount();
    expect(unobserve).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not download favorite images during login preloading', async () => {
    resetStickerPacksCache();
    resetStickerFavorites();
    const listPacks = vi.spyOn(api, 'listStickers').mockResolvedValue(packs);
    const listFavorites = vi.spyOn(api, 'listStickerFavorites').mockResolvedValue({ ids: ['fav'], stickers: [] });
    const image = vi.fn();
    vi.stubGlobal('Image', image);
    preloadStickers();
    await waitFor(() => {
      expect(listPacks).toHaveBeenCalledTimes(1);
      expect(listFavorites).toHaveBeenCalledTimes(1);
    });
    await act(async () => undefined);
    expect(image).not.toHaveBeenCalled();
  });

  it('releases a pending animated thumbnail when the window becomes hidden', async () => {
    const ctx = stubCanvas(255);
    let finishDecode!: () => void;
    const decode = vi.fn(() => new Promise<void>((resolve) => { finishDecode = resolve; }));
    const release = vi.fn();
    class SlowImage {
      naturalWidth = 512;
      naturalHeight = 512;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      decode = decode;
      removeAttribute = release;
      set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    }
    vi.stubGlobal('Image', SlowImage);
    const { container, rerender } = render(<StickerThumb sticker={animated} />);
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    rerender(<StickerThumb sticker={animated} active={false} />);
    expect(release).toHaveBeenCalledWith('src');
    await act(async () => finishDecode());
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(container.querySelector('img, canvas')).toBeNull();
  });
});

describe('PasswordChangeForm', () => {
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Cambiar contraseña' }));
  const fill = (current: string, next: string, confirm: string) => {
    fireEvent.change(screen.getByLabelText('Contraseña actual'), { target: { value: current } });
    fireEvent.change(screen.getByLabelText('Nueva contraseña'), { target: { value: next } });
    fireEvent.change(screen.getByLabelText('Confirmar nueva contraseña'), { target: { value: confirm } });
  };
  const submit = () => fireEvent.submit(screen.getByRole('form', { name: 'Cambiar contraseña' }));

  it('validates locally before calling the server', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<PasswordChangeForm />);
    open();
    fill('vieja-contraseña', 'corta', 'corta');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('entre 8 y 128');
    fill('vieja-contraseña', 'nueva-contraseña', 'otra-cosa-distinta');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('no coincide');
    fill('misma-contraseña', 'misma-contraseña', 'misma-contraseña');
    submit();
    expect(screen.getByRole('alert')).toHaveTextContent('distinta');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends current and new password and reports the closed sessions', async () => {
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(json({ ok: true, revokedSessions: 2 })));
    vi.stubGlobal('fetch', fetchMock);
    render(<PasswordChangeForm />);
    open();
    fill('vieja-contraseña', 'nueva-contraseña', 'nueva-contraseña');
    submit();
    expect(await screen.findByRole('status')).toHaveTextContent('otros 2 dispositivos');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/password');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ currentPassword: 'vieja-contraseña', newPassword: 'nueva-contraseña' });
    expect(screen.queryByLabelText('Contraseña actual')).toBeNull();
  });

  it('explains a wrong current password and too many attempts', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ error: 'Current password is incorrect' }, 403))
      .mockResolvedValueOnce(json({ error: 'Too many failed attempts' }, 429));
    vi.stubGlobal('fetch', fetchMock);
    render(<PasswordChangeForm />);
    open();
    fill('mala-contraseña', 'nueva-contraseña', 'nueva-contraseña');
    submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('La contraseña actual no es correcta');
    submit();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Demasiados intentos'));
  });
});

describe('useRoomStore user:updated', () => {
  it('renames messages, replies, reactions and pins of that user in place', async () => {
    vi.spyOn(api, 'me').mockResolvedValue({ id: 1, username: 'alex', role: 'admin' });
    vi.spyOn(api, 'listChannels').mockResolvedValue([{ id: 1, name: 'general', type: 'text' }]);
    vi.spyOn(api, 'getChannelMessages').mockResolvedValue([
      { id: 10, channelId: 1, userId: 7, username: 'ana', content: 'a', createdAt: 1, reactions: [{ key: '👍', emoji: '👍', users: [{ id: 7, username: 'ana' }] }] },
      { id: 11, channelId: 1, userId: 1, username: 'alex', content: 'b', createdAt: 2, replyToId: 10, reply: { id: 10, userId: 7, username: 'ana', content: 'a', hasAttachment: false } },
    ]);
    vi.spyOn(api, 'getChannelPins').mockResolvedValue([{ id: 10, channelId: 1, userId: 7, username: 'ana', content: 'a', createdAt: 1, pinnedAt: 5 }]);
    const sockets: MockWebSocket[] = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
    }
    vi.stubGlobal('WebSocket', MockWebSocket);
    const { result } = renderHook(() => useRoomStore());
    await waitFor(() => expect(result.current.wsStatus).toBe('connected'));
    await waitFor(() => expect(result.current.messagesByChannel[1]).toHaveLength(2));
    await waitFor(() => expect(result.current.pinsByChannel[1]).toHaveLength(1));

    act(() =>
      void sockets[0]!.onmessage?.({
        data: JSON.stringify({ type: 'user:updated', user: { id: 7, username: 'Ana López', avatarUrl: '/api/users/7/avatar?v=x' } }),
      }),
    );
    const [first, second] = result.current.messagesByChannel[1]!;
    expect(first).toMatchObject({ username: 'Ana López', avatarUrl: '/api/users/7/avatar?v=x' });
    expect(first!.reactions![0]!.users).toEqual([{ id: 7, username: 'Ana López' }]);
    expect(second).toMatchObject({ username: 'alex' });
    expect(second!.reply).toMatchObject({ username: 'Ana López' });
    expect(result.current.pinsByChannel[1]![0]).toMatchObject({ username: 'Ana López' });
  });
});
