import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  OVERLAY_MIN_API,
  getOverlayClient,
  getOverlayHostStatus,
  isOverlayPage,
  type OverlayClientApi,
  type OverlayHostApi,
  type OverlayMessage,
  type OverlayShellState,
} from '../src/overlay/protocol.js';
import {
  OVERLAY_TOPIC_MIN_INTERVAL_MS,
  emitOverlayEvent,
  installOverlayFeed,
  publishOverlayTopic,
  resetOverlayFeedForTests,
} from '../src/overlay/feed.js';
import {
  OVERLAY_PREFS_KEY,
  getOverlayPrefs,
  normalizeWidgetPrefs,
  resetOverlayPrefsCacheForTests,
  setWidgetPrefs,
} from '../src/overlay/prefs.js';
import { OverlayApp } from '../src/overlay/OverlayApp.js';
import { OVERLAY_REACTION_MS } from '../src/overlay/widgets/ReactionsWidget.js';
import { NOW_PLAYING_MS } from '../src/overlay/widgets/NowPlayingWidget.js';
import { isReactionToMyStream, playlistTopic } from '../src/overlay/useOverlayAppFeed.js';
import { OverlaySettingsPanel, acceleratorFromKey } from '../src/components/OverlaySettingsPanel.js';
import type { StickerReaction } from '../src/types/discord.js';

function shellState(over: Partial<OverlayShellState> = {}): OverlayShellState {
  return {
    apiVersion: 1,
    platform: 'linux',
    enabled: true,
    running: true,
    visible: true,
    interactive: false,
    displayId: null,
    displays: [{ id: 1, label: 'A', primary: true, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
    hotkeys: { toggle: 'Alt+Shift+O', interact: 'Alt+Shift+I' },
    hotkeyErrors: [],
    capabilities: { supported: true, overFullscreen: 'yes', clickThrough: true, needsRestart: false, notes: [] },
    needsRestart: false,
    ...over,
  };
}

/** Fake shell bus: `host` is the main window side, `client` the overlay window side. */
function fakeShell(initial: OverlayShellState = shellState()) {
  let state = initial;
  const toOverlay = new Set<(m: OverlayMessage) => void>();
  const toMain = new Set<(m: OverlayMessage) => void>();
  const stateSubs = new Set<(s: OverlayShellState) => void>();
  const hotkeys = new Set<(n: 'toggle' | 'interact') => void>();
  const sentToOverlay: OverlayMessage[] = [];
  const setState = (patch: Partial<OverlayShellState>) => {
    state = { ...state, ...patch };
    for (const cb of stateSubs) cb(state);
    return Promise.resolve(state);
  };
  const sub = <T,>(set: Set<T>, cb: T) => {
    set.add(cb);
    return () => {
      set.delete(cb);
    };
  };
  const host: OverlayHostApi = {
    apiVersion: 1,
    getState: () => Promise.resolve(state),
    setEnabled: vi.fn((enabled: boolean) => setState({ enabled })),
    setDisplay: vi.fn((displayId: number | null) => setState({ displayId })),
    setHotkeys: vi.fn((hk) => setState({ hotkeys: { ...state.hotkeys, ...hk } })),
    setVisible: vi.fn((visible: boolean) => setState({ visible })),
    setInteractive: vi.fn((interactive: boolean) => setState({ interactive })),
    relaunch: vi.fn(),
    post: (m) => {
      sentToOverlay.push(m);
      for (const cb of toOverlay) cb(JSON.parse(JSON.stringify(m)));
    },
    onMessage: (cb) => sub(toMain, cb),
    onState: (cb) => sub(stateSubs, cb),
  };
  const client: OverlayClientApi = {
    apiVersion: 1,
    platform: 'linux',
    getState: () => Promise.resolve(state),
    setInteractive: vi.fn((interactive: boolean) => setState({ interactive })),
    setVisible: vi.fn((visible: boolean) => setState({ visible })),
    post: (m) => {
      for (const cb of toMain) cb(m);
    },
    onMessage: (cb) => sub(toOverlay, cb),
    onState: (cb) => sub(stateSubs, cb),
    onHotkey: (cb) => sub(hotkeys, cb),
  };
  return { host, client, setState, sentToOverlay };
}

function reaction(over: Partial<StickerReaction> = {}): StickerReaction {
  return {
    reactionId: 'r1',
    voiceChannelId: 1,
    userId: 2,
    username: 'Ana',
    stickerId: 'abcdef12',
    streamId: 'user-7:screen_share',
    animated: false,
    hasSound: false,
    soundMs: null,
    sentAtMs: 0,
    ...over,
  };
}

// jsdom has no PointerEvent: without it fireEvent.pointer* drops clientX/clientY.
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventPolyfill;
}

beforeEach(() => {
  localStorage.removeItem(OVERLAY_PREFS_KEY);
  resetOverlayPrefsCacheForTests();
  resetOverlayFeedForTests();
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
});

describe('overlay protocol', () => {
  it('detects the shell API and its version', () => {
    expect(getOverlayHostStatus({})).toEqual({ kind: 'none' });
    expect(getOverlayHostStatus({ discord2Desktop: { isDesktop: true } })).toEqual({ kind: 'outdated', apiVersion: 0 });
    expect(
      getOverlayHostStatus({ discord2Desktop: { isDesktop: true, overlay: { apiVersion: OVERLAY_MIN_API - 1 } } }).kind,
    ).toBe('outdated');
    const { host, client } = fakeShell();
    expect(getOverlayHostStatus({ discord2Desktop: { isDesktop: true, overlay: host } }).kind).toBe('ok');
    expect(getOverlayClient({ discord2Overlay: client })).toBe(client);
    expect(getOverlayClient({})).toBeNull();
    expect(isOverlayPage('/overlay')).toBe(true);
    expect(isOverlayPage('/')).toBe(false);
  });
});

describe('overlay feed (main window)', () => {
  it('sends snapshots only while the overlay runs, dedupes them and replays on hello', async () => {
    const shell = fakeShell(shellState({ running: false }));
    installOverlayFeed({ discord2Desktop: { isDesktop: true, overlay: shell.host } });
    await Promise.resolve();
    publishOverlayTopic('voice', { a: 1 });
    expect(shell.sentToOverlay).toHaveLength(0);

    await act(async () => {
      await shell.setState({ running: true });
    });
    expect(shell.sentToOverlay).toEqual([{ type: 'feed', topic: 'voice', data: { a: 1 } }]);
    publishOverlayTopic('voice', { a: 1 });
    expect(shell.sentToOverlay).toHaveLength(1);
    publishOverlayTopic('voice', { a: 2 });
    emitOverlayEvent('reaction', { reactionId: 'x' });
    expect(shell.sentToOverlay.slice(1)).toEqual([
      { type: 'feed', topic: 'voice', data: { a: 2 } },
      { type: 'event', topic: 'reaction', data: { reactionId: 'x' } },
    ]);

    shell.client.post({ type: 'hello' });
    expect(shell.sentToOverlay.at(-1)).toEqual({ type: 'feed', topic: 'voice', data: { a: 2 } });
  });

  it('limits each topic to one update per interval and always delivers the last value', async () => {
    vi.useFakeTimers();
    const shell = fakeShell(shellState({ running: true }));
    installOverlayFeed({ discord2Desktop: { isDesktop: true, overlay: shell.host } });
    await act(async () => {
      await Promise.resolve();
    });
    publishOverlayTopic('voice', { speaking: 1 });
    publishOverlayTopic('voice', { speaking: 2 });
    publishOverlayTopic('voice', { speaking: 3 });
    publishOverlayTopic('playlist', { id: 'a' });
    const voice = () => shell.sentToOverlay.filter((m) => m.topic === 'voice').map((m) => m.data);
    expect(voice()).toEqual([{ speaking: 1 }]);
    expect(shell.sentToOverlay.some((m) => m.topic === 'playlist')).toBe(true);
    vi.advanceTimersByTime(OVERLAY_TOPIC_MIN_INTERVAL_MS);
    expect(voice()).toEqual([{ speaking: 1 }, { speaking: 3 }]);
    vi.advanceTimersByTime(OVERLAY_TOPIC_MIN_INTERVAL_MS * 4);
    expect(voice()).toHaveLength(2);
  });

  it('does nothing without a desktop shell', () => {
    installOverlayFeed({});
    expect(() => publishOverlayTopic('voice', null)).not.toThrow();
  });
});

describe('overlay app feed helpers', () => {
  it('only my own screen shares count as reactions to my stream', () => {
    expect(isReactionToMyStream(reaction(), 7)).toBe(true);
    expect(isReactionToMyStream(reaction({ streamId: 'user-70:screen_share' }), 7)).toBe(false);
    expect(isReactionToMyStream(reaction({ streamId: 'playlist' }), 7)).toBe(false);
    expect(isReactionToMyStream(reaction({ streamId: null }), 7)).toBe(false);
  });

  it('playlist topic carries current and next track', () => {
    const t = playlistTopic({
      queue: [
        { id: 1, url: 'u1', title: 'Uno', addedBy: 'Ana' },
        { id: 2, url: 'u2', title: 'Dos' },
      ],
      currentIndex: 0,
      isPlaying: true,
      positionSec: 0,
      updatedAtMs: 0,
    });
    expect(t).toEqual({
      current: { id: '1', title: 'Uno', addedBy: 'Ana' },
      next: { id: '2', title: 'Dos' },
      isPlaying: true,
    });
  });
});

describe('overlay prefs', () => {
  it('normalizes and persists per-widget prefs', () => {
    const d = { enabled: true, x: 0.5, y: 0.5, opacity: 1, size: 'm' as const };
    expect(normalizeWidgetPrefs({ x: 4, opacity: 0, size: 'xl', enabled: 'no' }, d)).toEqual({
      enabled: true,
      x: 1,
      y: 0.5,
      opacity: 0.3,
      size: 'm',
    });
    setWidgetPrefs('participants', d, { enabled: false });
    expect(JSON.parse(localStorage.getItem(OVERLAY_PREFS_KEY)!).widgets.participants.enabled).toBe(false);
    resetOverlayPrefsCacheForTests();
    expect(getOverlayPrefs().widgets.participants.enabled).toBe(false);
  });
});

describe('overlay page', () => {
  it('explains itself in a plain browser', () => {
    render(<OverlayApp client={null} />);
    expect(screen.getByText('Solo en la app de escritorio')).toBeInTheDocument();
  });

  it('says hello and renders the call roster with speaking and muted state', () => {
    const shell = fakeShell();
    const hello = vi.fn();
    shell.host.onMessage(hello);
    render(<OverlayApp client={shell.client} />);
    expect(hello).toHaveBeenCalledWith({ type: 'hello' });
    act(() => {
      shell.host.post({
        type: 'feed',
        topic: 'voice',
        data: {
          channelName: 'General',
          participants: [
            { identity: 'user-1', name: 'Ana', isLocal: true, speaking: true, micMuted: false, deafened: false, sharing: true },
            { identity: 'user-2', name: 'Beto', isLocal: false, speaking: false, micMuted: true, deafened: true, sharing: false },
          ],
        },
      });
    });
    expect(screen.getByLabelText('Llamada: General')).toBeInTheDocument();
    expect(screen.getByText('Ana').closest('li')).toHaveClass('is-speaking');
    expect(screen.getByText('Beto').closest('li')).not.toHaveClass('is-speaking');
    expect(screen.getByLabelText('Micro silenciado')).toBeInTheDocument();
    expect(screen.getByLabelText('Audio silenciado')).toBeInTheDocument();
    expect(screen.getByLabelText('Transmitiendo')).toBeInTheDocument();

    act(() => shell.host.post({ type: 'feed', topic: 'voice', data: null }));
    expect(screen.queryByLabelText('Llamada: General')).toBeNull();
  });

  it('API v2: tells the shell when nothing is on screen so it can hide the window', async () => {
    const shell = fakeShell();
    const setContentVisible = vi.fn();
    const client = { ...shell.client, apiVersion: 2, setContentVisible };
    render(<OverlayApp client={client} />);
    expect(setContentVisible).toHaveBeenLastCalledWith(false);
    const roster = {
      channelName: 'General',
      participants: [{ identity: 'user-1', name: 'Ana', isLocal: true, speaking: false, micMuted: false, deafened: false, sharing: false }],
    };
    act(() => shell.host.post({ type: 'feed', topic: 'voice', data: roster }));
    await waitFor(() => expect(setContentVisible).toHaveBeenLastCalledWith(true));
    const calls = setContentVisible.mock.calls.length;
    act(() => shell.host.post({ type: 'feed', topic: 'voice', data: { ...roster, channelName: 'Otra' } }));
    await Promise.resolve();
    expect(setContentVisible.mock.calls.length).toBe(calls);
    act(() => shell.host.post({ type: 'feed', topic: 'voice', data: null }));
    await waitFor(() => expect(setContentVisible).toHaveBeenLastCalledWith(false));
  });

  it('works with an API v1 shell that cannot hide the window', () => {
    const shell = fakeShell();
    expect(() => render(<OverlayApp client={shell.client} />)).not.toThrow();
  });

  it('shows stickers sent to my stream for a few seconds', () => {
    vi.useFakeTimers();
    const shell = fakeShell();
    render(<OverlayApp client={shell.client} />);
    act(() =>
      shell.host.post({ type: 'event', topic: 'reaction', data: { reactionId: 'r1', stickerId: 'abcdef12', username: 'Ana' } }),
    );
    const img = document.querySelector('.ov-reaction img');
    expect(img).toHaveAttribute('src', '/api/stickers/abcdef12/image');
    expect(screen.getByText('Ana')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(OVERLAY_REACTION_MS + 10);
    });
    expect(document.querySelector('.ov-reaction')).toBeNull();
  });

  it('pops «Ahora suena» on a track change, not on the first snapshot', () => {
    vi.useFakeTimers();
    const shell = fakeShell();
    render(<OverlayApp client={shell.client} />);
    const send = (id: string, title: string) =>
      act(() =>
        shell.host.post({
          type: 'feed',
          topic: 'playlist',
          data: { current: { id, title }, next: { id: 'n', title: 'Siguiente tema' }, isPlaying: true },
        }),
      );
    send('1', 'Primera');
    expect(screen.queryByText('Primera')).toBeNull();
    send('2', 'Segunda');
    expect(screen.getByText('Segunda')).toBeInTheDocument();
    expect(screen.getByText('Después: Siguiente tema')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(NOW_PLAYING_MS + 10);
    });
    expect(screen.queryByText('Segunda')).toBeNull();
  });

  it('edit mode shows placeholders, hides disabled widgets and saves dragged positions', async () => {
    const shell = fakeShell(shellState({ interactive: true }));
    setWidgetPrefs('now-playing', { enabled: true, x: 0.97, y: 0.94, opacity: 0.95, size: 'm' }, { enabled: false });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1000 });
    render(<OverlayApp client={shell.client} />);
    await screen.findByText('Editando el overlay');
    expect(screen.getByText('Participantes de la llamada', { selector: '.ov-placeholder' })).toBeInTheDocument();
    expect(document.querySelector('[data-widget="now-playing"]')).toBeNull();

    const frame = document.querySelector('[data-widget="participants"]') as HTMLElement;
    frame.setPointerCapture = () => undefined;
    fireEvent.pointerDown(frame, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(frame, { clientX: 300, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(frame, { pointerId: 1 });
    const saved = getOverlayPrefs().widgets.participants;
    expect(saved.x).toBeCloseTo(0.21);
    expect(saved.y).toBeCloseTo(0.42);

    fireEvent.click(screen.getByRole('button', { name: 'Listo' }));
    expect(shell.client.setInteractive).toHaveBeenCalledWith(false);
    await waitFor(() => expect(screen.queryByText('Editando el overlay')).toBeNull());
  });
});

describe('overlay settings panel', () => {
  it('accelerators from key presses', () => {
    const k = (over: Partial<Parameters<typeof acceleratorFromKey>[0]>) =>
      acceleratorFromKey({ key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...over });
    expect(k({ code: 'KeyO', key: 'O', altKey: true, shiftKey: true })).toBe('Alt+Shift+O');
    expect(k({ code: 'KeyO', key: 'o' })).toBeNull();
    expect(k({ code: 'KeyO', key: 'O', shiftKey: true })).toBeNull();
    expect(k({ key: 'F9', code: 'F9', shiftKey: true })).toBe('Shift+F9');
    expect(k({ key: 'F9', code: 'F9' })).toBe('F9');
    expect(k({ key: 'Shift', code: 'ShiftLeft', shiftKey: true })).toBeNull();
  });

  it('is empty outside the desktop app and warns on an outdated shell', () => {
    const { container } = render(<OverlaySettingsPanel />);
    expect(container).toBeEmptyDOMElement();
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { isDesktop: true };
    render(<OverlaySettingsPanel />);
    expect(screen.getByText(/app de escritorio es antigua/)).toBeInTheDocument();
  });

  it('toggles the overlay, offers a restart and edits widgets', async () => {
    const shell = fakeShell(shellState({ enabled: false, running: false }));
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { isDesktop: true, overlay: shell.host };
    render(<OverlaySettingsPanel />);
    const toggle = await screen.findByRole('switch', { name: /Overlay en pantalla/ });
    await waitFor(() => expect(toggle).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(shell.host.setEnabled).toHaveBeenCalledWith(true);
    await act(async () => {
      await shell.setState({
        running: true,
        needsRestart: true,
        capabilities: { supported: false, overFullscreen: 'no', clickThrough: false, needsRestart: true, notes: ['wayland-needs-xwayland'] },
      });
    });
    expect(screen.getByText(/Tu sesión es Wayland/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Reiniciar ahora/ }));
    expect(shell.host.relaunch).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Colocar widgets/ }));
    expect(shell.host.setInteractive).toHaveBeenCalledWith(true);

    const widgetSwitch = screen.getByRole('switch', { name: /Participantes de la llamada/ });
    fireEvent.click(widgetSwitch);
    expect(getOverlayPrefs().widgets.participants.enabled).toBe(false);

    const hotkey = screen.getByLabelText('Atajo: Mostrar u ocultar');
    fireEvent.focus(hotkey);
    fireEvent.keyDown(hotkey, { key: 'p', code: 'KeyP', ctrlKey: true, altKey: true });
    expect(shell.host.setHotkeys).toHaveBeenCalledWith({ toggle: 'Ctrl+Alt+P' });
  });
});
