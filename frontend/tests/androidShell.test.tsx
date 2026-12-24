import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import {
  focusLost,
  handleAndroidBack,
  installAndroidBackButton,
  isAndroidShell,
  useAndroidCallService,
  useAndroidAudioRoutes,
  setAndroidCallMuted,
  registerAndroidPush,
  unregisterAndroidPush,
  clearAndroidPush,
  useAndroidNotices,
} from '../src/utils/androidShell.js';

type Listener = (e: never) => void;

/** Fake `window.Capacitor` with the shell's plugins; returns the spies and a way to fire plugin events. */
function installFakeShell() {
  const listeners = new Map<string, Listener>();
  // Like the bridge Capacitor injects into a remote page: the handle comes back synchronously.
  const addListener = vi.fn((event: string, cb: Listener) => {
    listeners.set(event, cb);
    return { remove: vi.fn() };
  });
  const call = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), addListener };
  const shell = { minimize: vi.fn(async () => undefined) };
  const app = { addListener };
  (window as unknown as { Capacitor?: unknown }).Capacitor = {
    getPlatform: () => 'android',
    Plugins: { Call: call, Shell: shell, App: app },
  };
  const fire = (event: string, payload?: unknown) => listeners.get(event)?.(payload as never);
  return { call, shell, fire };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  document.body.innerHTML = '';
});

describe('isAndroidShell / focusLost', () => {
  it('is false in a browser and true inside the Android shell', () => {
    expect(isAndroidShell()).toBe(false);
    installFakeShell();
    expect(isAndroidShell()).toBe(true);
  });

  it('mutes on a lost or transient focus, never on ducking', () => {
    expect(focusLost('loss')).toBe(true);
    expect(focusLost('loss_transient')).toBe(true);
    expect(focusLost('duck')).toBe(false);
    expect(focusLost('gain')).toBe(false);
  });
});

function Stage(props: Parameters<typeof useAndroidCallService>[0]) {
  useAndroidCallService(props);
  return null;
}

describe('useAndroidCallService', () => {
  it('does nothing outside Android', () => {
    expect(() => render(<Stage channelName="general" onHangup={vi.fn()} onFocusLost={vi.fn()} onFocusRegained={vi.fn()} />)).not.toThrow();
  });

  it('starts the call service on join, relays focus and hangup, and stops it on leave', async () => {
    const { call, fire } = installFakeShell();
    const handlers = { onHangup: vi.fn(), onFocusLost: vi.fn(), onFocusRegained: vi.fn() };
    const view = render(<Stage channelName="general" {...handlers} />);
    await flush();
    expect(call.start).toHaveBeenCalledWith(expect.objectContaining({ title: 'En la sala · general' }));

    fire('audioFocus', { state: 'loss_transient' });
    expect(handlers.onFocusLost).toHaveBeenCalledTimes(1);
    fire('audioFocus', { state: 'duck' });
    fire('audioFocus', { state: 'gain' });
    expect(handlers.onFocusLost).toHaveBeenCalledTimes(1);
    expect(handlers.onFocusRegained).toHaveBeenCalledTimes(1);
    fire('hangup');
    expect(handlers.onHangup).toHaveBeenCalledTimes(1);

    view.rerender(<Stage channelName="música" {...handlers} />);
    await flush();
    expect(call.start).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'En la sala · música' }));
    expect(call.stop).not.toHaveBeenCalled();

    view.unmount();
    expect(call.stop).toHaveBeenCalledTimes(1);
  });

  it('asks for the service again when the mic comes up, so it gains the microphone type', async () => {
    const { call } = installFakeShell();
    let refresh: () => void = () => undefined;
    function Probe() {
      refresh = useAndroidCallService({ channelName: 'general', onHangup: vi.fn(), onFocusLost: vi.fn(), onFocusRegained: vi.fn() });
      return null;
    }
    render(<Probe />);
    await flush();
    expect(call.start).toHaveBeenCalledTimes(1);
    refresh();
    expect(call.start).toHaveBeenCalledTimes(2);
    expect(call.start).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'En la sala · general' }));
  });
});

describe('handleAndroidBack', () => {
  it('closes an open dialog with Escape before anything else', () => {
    document.body.innerHTML = '<div class="app-shell nav-open"><div class="sidebar-backdrop"></div></div><div role="dialog" aria-modal="true"></div>';
    const keys: string[] = [];
    document.addEventListener('keydown', (e) => keys.push(e.key), { once: true });
    const backdropClick = vi.fn();
    document.querySelector('.sidebar-backdrop')!.addEventListener('click', backdropClick);
    const minimize = vi.fn();
    handleAndroidBack(document, minimize);
    expect(keys).toEqual(['Escape']);
    expect(backdropClick).not.toHaveBeenCalled();
    expect(minimize).not.toHaveBeenCalled();
  });

  it('closes the channel drawer when nothing else is open', () => {
    document.body.innerHTML = '<div class="app-shell nav-open"><div class="sidebar-backdrop"></div></div>';
    const backdropClick = vi.fn();
    document.querySelector('.sidebar-backdrop')!.addEventListener('click', backdropClick);
    const minimize = vi.fn();
    handleAndroidBack(document, minimize);
    expect(backdropClick).toHaveBeenCalledTimes(1);
    expect(minimize).not.toHaveBeenCalled();
  });

  it('sends the app to the background (never closes it) when there is nothing to close', () => {
    document.body.innerHTML = '<div class="app-shell"><div class="sidebar-backdrop"></div></div>';
    const minimize = vi.fn();
    handleAndroidBack(document, minimize);
    expect(minimize).toHaveBeenCalledTimes(1);
  });

  it('never breaks the page when the bridge misbehaves', () => {
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      getPlatform: () => 'android',
      Plugins: {
        Call: { start: () => { throw new Error('x'); }, stop: () => { throw new Error('x'); }, addListener: () => { throw new Error('x'); } },
        App: { addListener: () => 42 },
      },
    };
    expect(() => installAndroidBackButton()).not.toThrow();
    const view = render(<Stage channelName="general" onHangup={vi.fn()} onFocusLost={vi.fn()} onFocusRegained={vi.fn()} />);
    expect(() => view.unmount()).not.toThrow();
  });

  it('is wired to the shell back button', async () => {
    const { shell, fire } = installFakeShell();
    installAndroidBackButton();
    await flush();
    fire('backButton', { canGoBack: false });
    expect(shell.minimize).toHaveBeenCalledTimes(1);
  });
});

describe('ChannelSidebar inside the Android app', () => {
  it('hides Neko and the whiteboard (they need mouse and keyboard) and keeps the rest', async () => {
    const { ChannelSidebar } = await import('../src/components/ChannelSidebar.js');
    const { screen } = await import('@testing-library/react');
    const props = {
      user: { id: 1, username: 'alex', role: 'member' as const },
      channels: [{ id: 1, name: 'general', type: 'text' as const, nsfw: false }],
      activeChannelId: 1,
      activeVoiceChannelId: null,
      activeView: 'chat' as const,
      wsStatus: 'connected' as const,
      playlistPlaying: false,
      playlistCount: 0,
      onSelectTextChannel: vi.fn(),
      onJoinVoiceChannel: vi.fn(),
      onSelectView: vi.fn(),
      onCreateChannel: vi.fn(),
      onDeleteChannel: vi.fn(),
      onLogout: vi.fn(),
    };
    installFakeShell();
    render(<ChannelSidebar {...props} />);
    expect(screen.queryByRole('button', { name: /navegador \(neko\)/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /pizarrón/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /playlist/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /creación de stickers/i })).toBeInTheDocument();
  });
});

describe('androidClientHeaders', () => {
  it('identifies the Android app on login, and nothing in a browser', async () => {
    const { androidClientHeaders } = await import('../src/utils/androidShell.js');
    expect(androidClientHeaders()).toEqual({});
    installFakeShell();
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Discord2Android/0.1.0 (Pixel 6; Android 16)');
    expect(androidClientHeaders()).toEqual({ 'X-Discord2-Client': 'android/0.1.0' });
    ua.mockRestore();
  });
});

describe('avisos push (Android)', () => {
  function installPush(status: Record<string, boolean> = { configured: true, notifications: true, batteryExempt: true }) {
    const push = {
      configure: vi.fn(async () => ({ running: true })),
      clear: vi.fn(async () => undefined),
      status: vi.fn(async () => status),
      requestPermissions: vi.fn(async () => undefined),
      requestBatteryExemption: vi.fn(async () => undefined),
    };
    const cap = (window as unknown as { Capacitor?: { Plugins: Record<string, unknown> } }).Capacitor;
    if (cap) cap.Plugins.Push = push;
    return push;
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  afterEach(() => localStorage.clear());

  it('no hace nada fuera de Android', async () => {
    const fetchImpl = vi.fn();
    expect(await registerAndroidPush(fetchImpl as unknown as typeof fetch)).toBe(false);
    await unregisterAndroidPush(fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('pide el tópico al backend y lo pasa al plugin nativo', async () => {
    installFakeShell();
    const push = installPush();
    const fetchImpl = vi.fn(async () => json({ server: 'https://ntfy.ejemplo.com', topic: 'd2_abcdefghijklmnopqrstuvwx' }));
    expect(await registerAndroidPush(fetchImpl as unknown as typeof fetch)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith('/api/push/devices', expect.objectContaining({ method: 'POST', credentials: 'include' }));
    expect(push.configure).toHaveBeenCalledWith({ server: 'https://ntfy.ejemplo.com', topic: 'd2_abcdefghijklmnopqrstuvwx' });
    expect(push.requestPermissions).not.toHaveBeenCalled();
  });

  it('sin sesión o con avisos apagados en el servidor no configura nada', async () => {
    installFakeShell();
    const push = installPush();
    expect(await registerAndroidPush((async () => json({ error: 'x' }, 401)) as unknown as typeof fetch)).toBe(false);
    expect(await registerAndroidPush((async () => json({ error: 'x' }, 503)) as unknown as typeof fetch)).toBe(false);
    expect(await registerAndroidPush((async () => { throw new Error('sin red'); }) as unknown as typeof fetch)).toBe(false);
    expect(push.configure).not.toHaveBeenCalled();
  });

  it('pide permiso de notificaciones y, solo una vez, la excepción de batería', async () => {
    installFakeShell();
    const push = installPush({ configured: true, notifications: false, batteryExempt: false });
    const fetchImpl = (async () => json({ server: 'https://n.e', topic: 'd2_abcdefghijklmnopqrstuvwx' })) as unknown as typeof fetch;
    await registerAndroidPush(fetchImpl);
    await registerAndroidPush(fetchImpl);
    expect(push.requestPermissions).toHaveBeenCalledTimes(2);
    expect(push.requestBatteryExemption).toHaveBeenCalledTimes(1);
  });

  it('al cerrar sesión borra el tópico en el backend y deja de escuchar', async () => {
    installFakeShell();
    const push = installPush();
    const fetchImpl = vi.fn(async () => json({ ok: true }));
    await unregisterAndroidPush(fetchImpl as unknown as typeof fetch);
    expect(fetchImpl).toHaveBeenCalledWith('/api/push/devices/current', expect.objectContaining({ method: 'DELETE', credentials: 'include' }));
    await unregisterAndroidPush((async () => { throw new Error('sin red'); }) as unknown as typeof fetch);
    clearAndroidPush();
    await flush();
    expect(push.clear).toHaveBeenCalled();
  });
});

describe('Android: mute in the notification and audio output (A6/A7)', () => {
  it('the notification button reaches the web, and the web state reaches the notification', async () => {
    const { call, fire } = installFakeShell();
    const setMuted = vi.fn(async () => undefined);
    Object.assign(call, { setMuted });
    const onToggleMute = vi.fn();
    render(<Stage channelName="General" onHangup={vi.fn()} onToggleMute={onToggleMute} onFocusLost={vi.fn()} onFocusRegained={vi.fn()} />);
    await flush();
    fire('muteToggle');
    expect(onToggleMute).toHaveBeenCalledTimes(1);
    setAndroidCallMuted(true);
    expect(setMuted).toHaveBeenCalledWith({ muted: true });
  });

  it('lists the outputs, asks for Bluetooth once when a headset shows up and switches', async () => {
    const { call, fire } = installFakeShell();
    const routes = vi.fn(async () => ({ routes: ['earpiece', 'speaker'], current: 'speaker', bluetoothPermission: 'prompt' }));
    const requestBluetooth = vi.fn(async () => ({ routes: ['speaker', 'earpiece', 'bluetooth'], current: 'bluetooth', bluetoothPermission: 'granted' }));
    const setRoute = vi.fn(async ({ route }: { route: string }) => ({ routes: ['speaker', 'earpiece'], current: route, bluetoothPermission: 'granted' }));
    Object.assign(call, { routes, requestBluetooth, setRoute });
    let latest: ReturnType<typeof useAndroidAudioRoutes> | null = null;
    function Routes() {
      latest = useAndroidAudioRoutes(true);
      return null;
    }
    render(<Routes />);
    await act(async () => flush());
    expect(latest!.routes).toEqual(['speaker', 'earpiece']);
    expect(requestBluetooth).not.toHaveBeenCalled();
    await act(async () => {
      fire('routes', { routes: ['speaker', 'bluetooth'], current: 'speaker', bluetoothPermission: 'prompt' });
      await flush();
    });
    expect(requestBluetooth).toHaveBeenCalledTimes(1);
    expect(latest!.current).toBe('bluetooth');
    await act(async () => {
      fire('routes', { routes: ['speaker', 'bluetooth'], current: 'speaker', bluetoothPermission: 'prompt' });
      await flush();
    });
    expect(requestBluetooth).toHaveBeenCalledTimes(1);
    await act(async () => {
      latest!.select('earpiece');
      await flush();
    });
    expect(setRoute).toHaveBeenCalledWith({ route: 'earpiece' });
    expect(latest!.current).toBe('earpiece');
  });
});

describe('useAndroidNotices (aviso tocado → canal; leer → borrar avisos)', () => {
  function installPush() {
    const listeners = new Map<string, (e: unknown) => void>();
    const push = {
      clearChannel: vi.fn(async () => undefined),
      addListener: vi.fn((event: string, cb: (e: unknown) => void) => {
        listeners.set(event, cb);
        return { remove: vi.fn() };
      }),
    };
    (window as unknown as { Capacitor?: unknown }).Capacitor = { getPlatform: () => 'android', Plugins: { Push: push } };
    return { push, fire: (payload: unknown) => listeners.get('open')?.(payload) };
  }

  function Probe(props: { open: (t: { channelId: number; join: boolean }) => boolean; retryKey: unknown; viewing: number | null }) {
    useAndroidNotices({ open: props.open, retryKey: props.retryKey, viewingTextChannelId: props.viewing });
    return null;
  }

  it('opens the channel of a tapped notice, retrying until the channels load', async () => {
    const { fire } = installPush();
    let loaded = false;
    const open = vi.fn(() => loaded);
    const { rerender } = render(<Probe open={open} retryKey={0} viewing={null} />);
    await act(async () => {
      fire({ channelId: 7, join: true });
      await flush();
    });
    expect(open).toHaveBeenLastCalledWith({ channelId: 7, join: true });
    loaded = true;
    open.mockClear();
    rerender(<Probe open={open} retryKey={1} viewing={null} />);
    expect(open).toHaveBeenCalledWith({ channelId: 7, join: true });
    open.mockClear();
    rerender(<Probe open={open} retryKey={2} viewing={null} />);
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores bad payloads', async () => {
    const { fire } = installPush();
    const open = vi.fn(() => true);
    render(<Probe open={open} retryKey={0} viewing={null} />);
    fire({ channelId: 'x' });
    fire({ channelId: -3 });
    expect(open).not.toHaveBeenCalled();
  });

  it('clears the notices of the text channel being read', () => {
    const { push } = installPush();
    const { rerender } = render(<Probe open={() => true} retryKey={0} viewing={4} />);
    expect(push.clearChannel).toHaveBeenCalledWith({ channelId: 4 });
    rerender(<Probe open={() => true} retryKey={0} viewing={null} />);
    expect(push.clearChannel).toHaveBeenCalledTimes(1);
  });

  it('is a no-op outside Android', () => {
    expect(() => render(<Probe open={() => true} retryKey={0} viewing={4} />)).not.toThrow();
  });
});
