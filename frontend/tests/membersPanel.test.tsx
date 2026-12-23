import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MembersPanel } from '../src/components/MembersPanel.js';
import { TextChat } from '../src/components/TextChat.js';
import type { PresenceUser } from '../src/types/discord.js';
import { MEMBERS_PANEL_STORAGE_KEY, resetMembersPanelForTests, setMembersPanelOpen } from '../src/utils/membersPanel.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let registered: Array<{ id: number; username: string; avatarUrl: string | null; role: string }>;
const names = (rows: HTMLElement[]) => rows.map((li) => li.querySelector('.member-name')!.textContent);

let fetchMock: ReturnType<typeof vi.fn>;
const userFetches = () => fetchMock.mock.calls.filter(([url]) => url === '/api/users').length;

const online: PresenceUser[] = [
  { userId: 1, username: 'ana', role: 'admin' },
  { userId: 2, username: 'bea', role: 'member' },
];

beforeEach(() => {
  localStorage.clear();
  resetMembersPanelForTests();
  registered = [
    { id: 1, username: 'ana', avatarUrl: null, role: 'admin' },
    { id: 2, username: 'bea', avatarUrl: null, role: 'member' },
    { id: 3, username: 'cai', avatarUrl: null, role: 'member' },
    { id: 4, username: 'dani', avatarUrl: null, role: 'admin' },
  ];
  fetchMock = vi.fn((url: string) =>
    Promise.resolve(url === '/api/users' ? json({ users: registered }) : json({}, 404)),
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('MembersPanel', () => {
  it('lists who is online and, below and dimmed, who is not', async () => {
    render(<MembersPanel onlineUsers={online} />);
    const panel = screen.getByRole('complementary', { name: 'Miembros' });
    expect(within(panel).getByText('Conectados — 2')).toBeInTheDocument();
    expect(await within(panel).findByText('Desconectados — 2')).toBeInTheDocument();

    const onlineList = within(panel).getByRole('list', { name: 'Conectados' });
    expect(names(within(onlineList).getAllByRole('listitem'))).toEqual(['ana', 'bea']);
    const offlineList = within(panel).getByRole('list', { name: 'Desconectados' });
    const offline = within(offlineList).getAllByRole('listitem');
    expect(names(offline)).toEqual(['cai', 'dani']);
    expect(within(offline[1]!).getByText('ADMIN')).toBeInTheDocument();
    for (const row of offline) expect(row).toHaveClass('member-item', 'offline');
    for (const row of within(onlineList).getAllByRole('listitem')) expect(row).not.toHaveClass('offline');
  });

  it('hides the offline section when everybody is online', async () => {
    registered = registered.slice(0, 2);
    render(<MembersPanel onlineUsers={online} />);
    await waitFor(() => expect(userFetches()).toBe(1));
    expect(screen.queryByText(/Desconectados/)).toBeNull();
  });

  it('hides and shows from its own buttons and remembers the choice on this device', async () => {
    const { unmount } = render(<MembersPanel onlineUsers={online} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar miembros' }));
    expect(screen.queryByRole('complementary', { name: 'Miembros' })).toBeNull();
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('hidden');

    unmount();
    resetMembersPanelForTests(); // as after a reload
    render(<MembersPanel onlineUsers={online} />);
    expect(screen.queryByRole('complementary', { name: 'Miembros' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mostrar miembros (2 conectados)' }));
    expect(screen.getByRole('complementary', { name: 'Miembros' })).toBeInTheDocument();
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('shown');
  });

  it('leaves no rail where the view has its own button', () => {
    localStorage.setItem(MEMBERS_PANEL_STORAGE_KEY, 'hidden');
    const { container } = render(<MembersPanel onlineUsers={online} showRail={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('asks again for the list when someone unknown comes online, once', async () => {
    const { rerender } = render(<MembersPanel onlineUsers={online} />);
    await screen.findByText('Desconectados — 2');
    expect(userFetches()).toBe(1);

    registered.push({ id: 5, username: 'eva', avatarUrl: null, role: 'member' });
    const withEva = [...online, { userId: 5, username: 'eva' }];
    rerender(<MembersPanel onlineUsers={withEva} />);
    await waitFor(() => expect(userFetches()).toBe(2));
    rerender(<MembersPanel onlineUsers={[...withEva]} />);
    await act(async () => undefined);
    expect(userFetches()).toBe(2);
    expect(screen.getByText('Conectados — 3')).toBeInTheDocument();
    expect(screen.getByText('Desconectados — 2')).toBeInTheDocument();
  });
});

describe('MembersPanel on a phone', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 720px)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    resetMembersPanelForTests();
  });

  it('is a sheet that starts closed, closes with the backdrop or Escape, and is not remembered', () => {
    localStorage.setItem(MEMBERS_PANEL_STORAGE_KEY, 'shown');
    render(<MembersPanel onlineUsers={online} showRail={false} />);
    expect(screen.queryByRole('dialog', { name: 'Miembros' })).toBeNull();

    act(() => setMembersPanelOpen(true));
    expect(screen.getByRole('dialog', { name: 'Miembros' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Miembros' })).toBeNull();

    act(() => setMembersPanelOpen(true));
    fireEvent.click(screen.getByRole('button', { name: 'Cerrar miembros' }));
    expect(screen.queryByRole('dialog', { name: 'Miembros' })).toBeNull();
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('shown');
  });
});

describe('MembersPanel when the window crosses 720px', () => {
  it('starts as a closed sheet when narrow and gets the saved preference back when widened', () => {
    let narrow = true;
    const changeListeners = new Set<() => void>();
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() {
        return narrow;
      },
      media: query,
      addEventListener: (_: string, cb: () => void) => changeListeners.add(cb),
      removeEventListener: (_: string, cb: () => void) => changeListeners.delete(cb),
    }));
    const resize = (toNarrow: boolean) =>
      act(() => {
        narrow = toNarrow;
        for (const cb of [...changeListeners]) cb();
      });
    localStorage.setItem(MEMBERS_PANEL_STORAGE_KEY, 'shown');
    resetMembersPanelForTests();

    render(<MembersPanel onlineUsers={online} showRail={false} />);
    expect(screen.queryByRole('complementary', { name: 'Miembros' })).toBeNull();

    resize(false);
    expect(screen.getByRole('complementary', { name: 'Miembros' })).toBeInTheDocument();
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('shown');

    // An open sheet closes when the window gets wide; the saved choice is untouched.
    fireEvent.click(screen.getByRole('button', { name: 'Ocultar miembros' }));
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('hidden');
    resize(true);
    act(() => setMembersPanelOpen(true));
    expect(screen.getByRole('dialog', { name: 'Miembros' })).toBeInTheDocument();
    resize(false);
    expect(screen.queryByRole('complementary', { name: 'Miembros' })).toBeNull();
    expect(localStorage.getItem(MEMBERS_PANEL_STORAGE_KEY)).toBe('hidden');
  });
});

describe('chat header members button', () => {
  it('toggles the same shared panel state', () => {
    const channel = { id: 1, name: 'general', type: 'text' as const };
    const { container } = render(
      <>
        <TextChat channel={channel} messages={[]} onlineUsers={online} wsConnected onSendMessage={vi.fn()} />
        <MembersPanel onlineUsers={online} showRail={false} />
      </>,
    );
    const toggle = container.querySelector<HTMLButtonElement>('.members-toggle')!;
    expect(toggle).toHaveAccessibleName('Ocultar miembros');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.queryByRole('complementary', { name: 'Miembros' })).toBeNull();
    expect(toggle).toHaveAccessibleName('Mostrar miembros');
    fireEvent.click(toggle);
    expect(screen.getByRole('complementary', { name: 'Miembros' })).toBeInTheDocument();
  });
});
