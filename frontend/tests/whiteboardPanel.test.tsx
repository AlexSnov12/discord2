import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { WhiteboardWsMessage } from '../src/state/useRoomStore.js';

type El = { id: string; version: number; versionNonce: number; isDeleted: boolean; type: string; [k: string]: unknown };

/** Fake Excalidraw: exposes the props and a tiny imperative API backed by plain arrays. */
const fake = vi.hoisted(() => {
  const state = {
    elements: [] as Array<Record<string, unknown>>,
    files: {} as Record<string, { id: string; dataURL: string; mimeType: string }>,
    collaborators: new Map<string, unknown>(),
    props: null as null | Record<string, unknown>,
    toasts: [] as string[],
  };
  const api = {
    getSceneElementsIncludingDeleted: () => state.elements,
    getSceneElements: () => state.elements.filter((e) => !e.isDeleted),
    getAppState: () => ({ editingTextElement: null, newElement: null }),
    getFiles: () => state.files,
    updateScene: vi.fn((scene: { elements?: Array<Record<string, unknown>>; collaborators?: Map<string, unknown> }) => {
      if (scene.elements) state.elements = scene.elements;
      if (scene.collaborators) state.collaborators = scene.collaborators;
    }),
    addFiles: vi.fn((files: Array<{ id: string; dataURL: string; mimeType: string }>) => {
      for (const f of files) state.files[f.id] = f;
    }),
    setToast: vi.fn((t: { message: string }) => state.toasts.push(t.message)),
  };
  const exportToBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
  return { state, api, exportToBlob };
});

vi.mock('@excalidraw/excalidraw', async () => {
  const React = await import('react');
  return {
    CaptureUpdateAction: { NEVER: 'NEVER', IMMEDIATELY: 'IMMEDIATELY' },
    exportToBlob: fake.exportToBlob,
    MainMenu: Object.assign(() => null, {
      DefaultItems: { SaveAsImage: () => null, SearchMenu: () => null, Help: () => null },
    }),
    Excalidraw: (props: Record<string, unknown>) => {
      fake.state.props = props;
      React.useEffect(() => {
        (props.excalidrawAPI as (api: unknown) => void)(fake.api);
      }, []);
      return React.createElement('div', { 'data-testid': 'excalidraw' });
    },
  };
});
vi.mock('@excalidraw/excalidraw/index.css', () => ({}));

const { default: WhiteboardPanel } = await import('../src/whiteboard/WhiteboardPanel.js');

let nonce = 1;
const el = (id: string, version: number, extra: Partial<El> = {}): El => ({
  id,
  version,
  versionNonce: nonce++,
  isDeleted: false,
  type: 'rectangle',
  ...extra,
});

function setup(role: 'admin' | 'member' = 'member', wsStatus = 'connected') {
  const listeners = new Set<(m: WhiteboardWsMessage) => void>();
  const sent: WhiteboardWsMessage[] = [];
  const send = vi.fn((m: WhiteboardWsMessage) => {
    sent.push(m);
    return true;
  });
  const subscribe = (l: (m: WhiteboardWsMessage) => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  const emit = (m: WhiteboardWsMessage) => act(() => listeners.forEach((l) => l(m)));
  const view = render(
    <WhiteboardPanel user={{ id: 1, username: 'ana', role }} wsStatus={wsStatus} subscribe={subscribe} send={send} />,
  );
  /** Simulates a local edit: Excalidraw mutates its scene and calls onChange. */
  const change = (elements: El[]) =>
    act(() => {
      fake.state.elements = elements;
      (fake.state.props!.onChange as (e: unknown, a: unknown, f: unknown) => void)(elements, {}, fake.state.files);
    });
  const updates = () => sent.filter((m) => m.type === 'whiteboard:update').flatMap((m) => m.elements as El[]);
  return { sent, send, emit, change, updates, view };
}

describe('WhiteboardPanel sync', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fake.state.elements = [];
    fake.state.files = {};
    fake.state.collaborators = new Map();
    fake.state.toasts = [];
    fake.api.updateScene.mockClear();
    fake.api.addFiles.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('joins, loads the snapshot without echoing it, then sends only local changes', async () => {
    const { sent, emit, change, updates, view } = setup();
    await waitFor(() => expect(sent[0]).toEqual({ type: 'whiteboard:join' }));

    const remote = [el('r1', 3), el('r2', 1)];
    emit({ type: 'whiteboard:snapshot', elements: remote });
    expect(fake.api.updateScene).toHaveBeenCalledWith(expect.objectContaining({ elements: remote, captureUpdate: 'NEVER' }));

    change([...remote]); // Excalidraw re-emits the scene it was given: nothing new to send
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(updates()).toEqual([]);

    const drawn = el('mine', 1, { type: 'freedraw' });
    change([...remote, drawn]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(updates().map((e) => e.id)).toEqual(['mine']);

    view.unmount();
    expect(sent[sent.length - 1]).toEqual({ type: 'whiteboard:leave' });
  });

  it('applies remote updates and shows live cursors of other people', async () => {
    const { emit } = setup();
    emit({ type: 'whiteboard:snapshot', elements: [el('a', 1, { x: 0 })] });
    emit({ type: 'whiteboard:update', elements: [el('a', 2, { x: 50 }), el('b', 1)], userId: 2 });
    expect(fake.state.elements.map((e) => [e.id, e.x ?? null])).toEqual([
      ['a', 50],
      ['b', null],
    ]);

    emit({ type: 'whiteboard:cursor', userId: 2, username: 'beto', x: 10, y: 20, button: 'down', tool: 'pointer' });
    expect(fake.state.collaborators.get('2')).toMatchObject({ username: 'beto', pointer: { x: 10, y: 20 }, button: 'down' });
    emit({ type: 'whiteboard:peers', users: [{ id: 1, username: 'ana' }] });
    expect(fake.state.collaborators.has('2')).toBe(false);
    expect(screen.getByText('Solo tú')).toBeInTheDocument();
  });

  it('uploads a pasted image first and shares the element only once the server has it', async () => {
    let resolvePut: (r: Response) => void = () => undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') return new Promise<Response>((r) => (resolvePut = r));
      return Promise.resolve(new Response('', { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { emit, change, updates } = setup();
    emit({ type: 'whiteboard:snapshot', elements: [] });

    fake.state.files = { f1abcdefgh: { id: 'f1abcdefgh', dataURL: 'data:image/png;base64,iVBORw0KGgo=', mimeType: 'image/png' } };
    change([el('img', 1, { type: 'image', fileId: 'f1abcdefgh' })]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(fetchMock).toHaveBeenCalledWith('/api/whiteboard/files/f1abcdefgh', expect.objectContaining({ method: 'PUT' }));
    expect(updates()).toEqual([]); // not shared yet

    await act(async () => {
      resolvePut(new Response(JSON.stringify({ id: 'f1abcdefgh' }), { status: 201 }));
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(updates().map((e) => e.id)).toEqual(['img']);
  });

  it('downloads images that arrive from other people', async () => {
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    // A Response built from jsdom's Blob loses the bytes under Node's fetch, so the mock hands back the Blob itself.
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(png) } as Response));
    vi.stubGlobal('fetch', fetchMock);
    const { emit } = setup();
    emit({ type: 'whiteboard:snapshot', elements: [el('img', 1, { type: 'image', fileId: 'remotefile1' })] });
    await waitFor(() => expect(fake.api.addFiles).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/whiteboard/files/remotefile1', expect.objectContaining({ credentials: 'include' }));
    expect(fake.state.files.remotefile1?.dataURL).toMatch(/^data:image\/png;base64,/);
  });

  it('shows errors and only lets admins clear the board', async () => {
    const member = setup('member');
    member.emit({ type: 'error', requestType: 'whiteboard:update', message: 'The whiteboard is full (5000 elements)' });
    expect(fake.state.toasts).toContain('The whiteboard is full (5000 elements)');
    expect(screen.queryByRole('button', { name: 'Vaciar el pizarrón' })).toBeNull();
    member.view.unmount();

    const admin = setup('admin');
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    admin.emit({ type: 'whiteboard:snapshot', elements: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Vaciar el pizarrón' }));
    expect(admin.sent).toContainEqual({ type: 'whiteboard:clear' });
  });

  it('shows connecting / offline states and who is drawing', async () => {
    const offline = setup('member', 'disconnected');
    expect(screen.getByText('Sin señal')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: /Sin conexión/ })).toBeInTheDocument();
    offline.view.unmount();

    const { emit } = setup();
    expect(screen.getByText('Conectando', { selector: 'h3' })).toBeInTheDocument();
    emit({ type: 'whiteboard:snapshot', elements: [] });
    expect(screen.queryByText('Conectando', { selector: 'h3' })).toBeNull();
    expect(screen.getByRole('status', { name: /En directo/ })).toBeInTheDocument();

    emit({
      type: 'whiteboard:peers',
      users: [
        { id: 1, username: 'ana', avatarUrl: null },
        { id: 2, username: 'beto', avatarUrl: null },
      ],
    });
    expect(screen.getByText('2 aquí')).toBeInTheDocument();
    emit({ type: 'whiteboard:update', elements: [el('z', 1)], userId: 2 });
    expect(screen.getByText('beto dibuja')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(screen.queryByText('beto dibuja')).toBeNull();
  });

  it('exports the board as PNG from the header', async () => {
    const createUrl = vi.fn(() => 'blob:png');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { emit } = setup();
    const button = screen.getByRole('button', { name: 'Exportar como PNG' });
    expect(button).toBeDisabled();
    emit({ type: 'whiteboard:snapshot', elements: [el('a', 1)] });
    fireEvent.click(button);
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect(fake.exportToBlob).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: 'image/png', appState: expect.objectContaining({ exportWithDarkMode: true }) }),
    );
    click.mockRestore();
  });
});
