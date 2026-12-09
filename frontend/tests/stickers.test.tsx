import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StickerPicker } from '../src/components/StickerPicker.js';
import { TextChat } from '../src/components/TextChat.js';
import type { StickerPack, User } from '../src/types/discord.js';

const packs: StickerPack[] = [
  {
    id: 'p1', name: 'Gatitos', author: 'Ana', userId: 1, username: 'ana', createdAt: 1,
    stickers: [
      { id: 'aaaaaaaa-0001', animated: false, hasSound: false, soundMs: null },
      { id: 'aaaaaaaa-0002', animated: true, hasSound: false, soundMs: null },
    ],
  },
  {
    id: 'p2', name: 'Perritos', author: null, userId: 2, username: 'beto', createdAt: 2,
    stickers: [{ id: 'bbbbbbbb-0001', animated: false, hasSound: false, soundMs: null }],
  },
];
const ana: User = { id: 1, username: 'ana', role: 'member' };
const admin: User = { id: 9, username: 'root', role: 'admin' };
const other: User = { id: 3, username: 'cai', role: 'member' };

function mockFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn((url: string, init?: RequestInit) => Promise.resolve(handler(String(url), init)));
  vi.stubGlobal('fetch', fn);
  return fn;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('StickerPicker', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mockFetch((url) => (url === '/api/stickers' ? json({ packs }) : json({ error: 'nope' }, 404)));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('groups server packs under Stikers base and filters by pack', async () => {
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    // Always opens on Favoritos.
    expect(await screen.findByRole('tab', { name: 'Favoritos' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    expect(screen.getByRole('tab', { name: 'Stikers base' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getAllByRole('button', { name: 'Sticker' })).toHaveLength(3);

    const select = screen.getByLabelText('Paquete de stikers base');
    fireEvent.change(select, { target: { value: 'p1' } });
    expect(screen.getAllByRole('button', { name: 'Sticker' })).toHaveLength(2);
    fireEvent.change(select, { target: { value: 'p2' } });
    expect(screen.getAllByRole('button', { name: 'Sticker' })).toHaveLength(1);
  });

  it('calls onPick with the chosen sticker', async () => {
    const onPick = vi.fn();
    render(<StickerPicker user={ana} onPick={onPick} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Sticker' }))[0]!);
    expect(onPick).toHaveBeenCalledWith(packs[0]!.stickers[0]);
  });

  it('disables stickers and shows the notice while disabled', async () => {
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} disabled notice="Espera 7 s" />);
    expect(await screen.findByText('Espera 7 s')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    for (const b of screen.getAllByRole('button', { name: 'Sticker' })) expect(b).toBeDisabled();
  });

  it('shows the delete button only to the importer or an admin', async () => {
    const { unmount } = render(<StickerPicker user={other} onPick={() => undefined} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.change(screen.getByLabelText('Paquete de stikers base'), { target: { value: 'p1' } });
    expect(screen.queryByRole('button', { name: 'Borrar paquete' })).toBeNull();
    unmount();
    const owner = render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.change(screen.getByLabelText('Paquete de stikers base'), { target: { value: 'p1' } });
    expect(await screen.findByRole('button', { name: 'Borrar paquete' })).toBeInTheDocument();
    owner.unmount();
    render(<StickerPicker user={admin} onPick={() => undefined} onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.change(screen.getByLabelText('Paquete de stikers base'), { target: { value: 'p1' } });
    expect(await screen.findByRole('button', { name: 'Borrar paquete' })).toBeInTheDocument();
  });

  it('imports a pack sending the raw file and shows the server error', async () => {
    const fetchMock = mockFetch((url, init) => {
      if (url === '/api/stickers') return json({ packs: [] });
      if (url.startsWith('/api/stickers/packs?name=') && init?.method === 'POST') {
        return decodeURIComponent(url).includes('malo') ? json({ error: 'no es un zip válido' }, 400) : json({ pack: packs[1] }, 201);
      }
      return json({}, 404);
    });
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={() => undefined} />);
    expect(await screen.findByText(/Aún no tienes favoritos/)).toBeInTheDocument();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;

    const good = new File(['zip'], 'gatos.wastickers');
    fireEvent.change(input, { target: { files: [good] } });
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Stikers base' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByTestId('sticker-grid-base')).toBeInTheDocument();
    const call = fetchMock.mock.calls.find(([u]) => String(u).startsWith('/api/stickers/packs'))!;
    expect(call[0]).toBe('/api/stickers/packs?name=gatos.wastickers');
    expect((call[1] as RequestInit).body).toBe(good);
    expect(new Headers((call[1] as RequestInit).headers).get('content-type')).toBe('application/octet-stream');

    fireEvent.change(input, { target: { files: [new File(['x'], 'malo.zip')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('no es un zip válido');
  });

  it('closes with Escape', async () => {
    const onClose = vi.fn();
    render(<StickerPicker user={ana} onPick={() => undefined} onClose={onClose} />);
    await screen.findByRole('tab', { name: 'Stikers base' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('in bar layout renders horizontal strip, close button and scrolls horizontally on wheel', async () => {
    const onClose = vi.fn();
    const { container } = render(
      <StickerPicker user={ana} layout="bar" notice="Un sticker cada 5 s" onPick={() => undefined} onClose={onClose} />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Stickers' });
    expect(dialog).toHaveClass('is-bar');
    expect(screen.getByText('Un sticker cada 5 s')).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    const grid = container.querySelector('.sticker-grid') as HTMLDivElement;
    Object.defineProperty(grid, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(grid, 'clientWidth', { configurable: true, value: 200 });
    grid.scrollLeft = 0;

    fireEvent.wheel(grid, { deltaY: 80 });
    expect(grid.scrollLeft).toBe(80);

    fireEvent.click(screen.getByRole('button', { name: 'Cerrar stickers' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('TextChat stickers', () => {
  const channel = { id: 5, name: 'general', type: 'text' as const };
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    mockFetch((url) => (url === '/api/stickers' ? json({ packs }) : json({}, 404)));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the picked sticker as an attachment with empty content', async () => {
    const onSend = vi.fn();
    render(<TextChat channel={channel} messages={[]} onlineUsers={[]} wsConnected currentUser={ana} onSendMessage={onSend} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stickers' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Stikers base' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Sticker' }))[0]!);
    expect(onSend).toHaveBeenCalledWith(5, '', '/api/stickers/aaaaaaaa-0001/image', undefined, expect.any(String));
    expect(screen.queryByRole('dialog', { name: 'Stickers' })).toBeNull();
  });

  it('renders sticker messages as sticker images', () => {
    render(
      <TextChat
        channel={channel}
        messages={[{ id: 1, channelId: 5, userId: 1, username: 'ana', content: '', attachmentUrl: '/api/stickers/aaaaaaaa-0001/image', createdAt: 1 }]}
        onlineUsers={[]}
        wsConnected
        onSendMessage={() => undefined}
      />,
    );
    const img = screen.getByRole('img', { name: 'Sticker' });
    expect(img).toHaveClass('chat-sticker');
    expect(img).toHaveAttribute('src', '/api/stickers/aaaaaaaa-0001/image');
  });
});
