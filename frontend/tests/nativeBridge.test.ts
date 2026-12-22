import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  NativeBridgeClient,
  isDesktopApp,
  NATIVE_BRIDGE_URL,
  isViewerParticipant,
  NATIVE_PROTOCOL_CURRENT,
  NATIVE_PROTOCOL_MIN,
  nativeProtocolCompatibility,
  parseNativeParticipants,
} from '../src/utils/nativeBridge.js';

type Responder = (msg: { id: number; method: string; params: Record<string, unknown> }) => unknown;

function installMockWebSocket(opts: { open: boolean; responder?: Responder }) {
  const sockets: MockWebSocket[] = [];
  class MockWebSocket {
    static OPEN = 1;
    readyState = 0;
    url: string;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      if (opts.open) {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      // When closed, never call onopen/onerror: simulates a port that does not answer.
    }
    send(data: string) {
      this.sent.push(data);
      const msg = JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> };
      const result = (opts.responder ? opts.responder(msg) : { ok: true }) as
        | { __error?: string }
        | undefined;
      const reply = result?.__error
        ? { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: result.__error } }
        : { jsonrpc: '2.0', id: msg.id, result };
      queueMicrotask(() => {
        this.onmessage?.({ data: JSON.stringify(reply) });
      });
    }
    close() {
      this.readyState = 3;
    }
    emit(payload: unknown) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    drop() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  vi.stubGlobal('WebSocket', MockWebSocket);
  return sockets;
}

describe('NativeBridgeClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as unknown as { discord2Desktop?: unknown }).discord2Desktop;
  });

  it('resolves JSON-RPC joinRoom / setMicMuted over the local WebSocket', async () => {
    const sockets = installMockWebSocket({ open: true });
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100 });

    await expect(bridge.connect()).resolves.toBe(true);
    expect(bridge.isConnected()).toBe(true);
    expect(sockets[0]!.url).toBe(NATIVE_BRIDGE_URL);

    await expect(bridge.joinRoom('wss://example.test/livekit', 'jwt')).resolves.toEqual({ ok: true });
    await expect(bridge.setMicMuted(true)).resolves.toEqual({ ok: true });

    const sent = sockets[0]!.sent.map((s) => JSON.parse(s));
    expect(sent[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'join_room',
      params: { url: 'wss://example.test/livekit', token: 'jwt' },
    });
    expect(sent[1]).toMatchObject({ method: 'set_mic_muted', params: { muted: true } });
    expect(sent[0].id).not.toBe(sent[1].id);
  });

  it('rejects requests that return a JSON-RPC error', async () => {
    installMockWebSocket({ open: true, responder: () => ({ __error: 'boom' }) });
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100 });
    await bridge.connect();
    await expect(bridge.leaveRoom()).rejects.toThrow('boom');
  });

  it('returns false cleanly when port 47821 does not answer within the timeout', async () => {
    installMockWebSocket({ open: false });
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 30 });
    await expect(bridge.connect()).resolves.toBe(false);
    expect(bridge.isConnected()).toBe(false);
    await expect(bridge.setMicMuted(true)).rejects.toThrow(/no conectado/i);
  });

  it('dispatches media events and reports transport loss', async () => {
    const sockets = installMockWebSocket({ open: true });
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100 });
    await bridge.connect();

    const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
    bridge.onEvent((ev) => events.push(ev));

    sockets[0]!.emit({
      jsonrpc: '2.0',
      method: 'media_event',
      params: { event: 'mic_muted_changed', data: { muted: true } },
    });
    sockets[0]!.drop();

    expect(events).toEqual([
      { event: 'mic_muted_changed', data: { muted: true } },
      { event: 'bridge_disconnected' },
    ]);
    expect(bridge.isConnected()).toBe(false);
  });

  it('falls back to legacy Tauri native_ipc_request when the WebSocket is unavailable', async () => {
    installMockWebSocket({ open: false });
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== 'native_ipc_request') return 1;
      const req = args?.request as { id: number; method: string };
      if (req.method === 'get_status') {
        return { jsonrpc: '2.0', id: req.id, result: { connected: false } };
      }
      return { jsonrpc: '2.0', id: req.id, result: { ok: true, method: req.method } };
    });
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke };

    const bridge = new NativeBridgeClient({ connectTimeoutMs: 20 });
    await expect(bridge.connect()).resolves.toBe(true);
    expect(bridge.getTransport()).toBe('ipc');

    await expect(bridge.setDeafened(true)).resolves.toEqual({ ok: true, method: 'set_deafened' });
    expect(invoke).toHaveBeenLastCalledWith('native_ipc_request', {
      request: expect.objectContaining({ method: 'set_deafened', params: { deafened: true } }),
    });
  });

  it('parses the native participant roster defensively', () => {
    expect(parseNativeParticipants(undefined)).toEqual([]);
    expect(parseNativeParticipants({})).toEqual([]);
    expect(
      parseNativeParticipants([
        { identity: 'user-1', name: 'Alex', is_local: true, mic_muted: false, screen_sharing: true },
        { identity: 'user-2', name: '  ', mic_muted: true },
        { identity: 'user-2-viewer', name: 'Viewer' },
        { name: 'no identity' },
        null,
        'junk',
      ]),
    ).toEqual([
      { identity: 'user-1', name: 'Alex', is_local: true, mic_muted: false, screen_sharing: true },
      { identity: 'user-2', name: 'user-2', is_local: false, mic_muted: true, screen_sharing: false },
    ]);
  });

  it('detects viewer participants by identity suffix or metadata', () => {
    expect(isViewerParticipant({ identity: 'user-1-viewer' })).toBe(true);
    expect(isViewerParticipant({ identity: 'user-1', metadata: '{"isViewer":true}' })).toBe(true);
    expect(isViewerParticipant({ identity: 'user-1', metadata: '{"role":"admin"}' })).toBe(false);
    expect(isViewerParticipant({ identity: 'user-1', metadata: 'not json' })).toBe(false);
  });

  it('skips ws:// probing outside the desktop app when requireDesktop is enabled', async () => {
    const sockets = installMockWebSocket({ open: true });
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100, requireDesktop: true });

    await expect(bridge.connect()).resolves.toBe(false);
    expect(bridge.isConnected()).toBe(false);
    expect(sockets).toHaveLength(0);
  });

  it('allows connecting when requireDesktop is enabled inside a legacy Tauri runtime', async () => {
    const sockets = installMockWebSocket({ open: true });
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: vi.fn(),
    };
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100, requireDesktop: true });

    await expect(bridge.connect()).resolves.toBe(true);
    expect(bridge.isConnected()).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it('detects the Electron shell through window.discord2Desktop and prefers its IPC bridge', async () => {
    const sockets = installMockWebSocket({ open: true });
    expect(isDesktopApp()).toBe(false);
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      shell: 'electron',
      nativeRequest: vi.fn(async (req: { id: number }) => ({ jsonrpc: '2.0', id: req.id, result: {} })),
      onNativeEvent: vi.fn(() => () => undefined),
    };
    expect(isDesktopApp()).toBe(true);

    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100, requireDesktop: true });
    await expect(bridge.connect()).resolves.toBe(true);
    // The engine refuses unauthenticated loopback WebSockets: never try one from the shell.
    expect(bridge.getTransport()).toBe('ipc');
    expect(sockets).toHaveLength(0);
  });

  it('inside an older Electron shell whose IPC fails, still falls back to ws://', async () => {
    const sockets = installMockWebSocket({ open: true });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      shell: 'electron',
      nativeRequest: vi.fn(async () => {
        throw new Error('no engine');
      }),
      onNativeEvent: vi.fn(() => () => undefined),
    };
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100, requireDesktop: true });
    await expect(bridge.connect()).resolves.toBe(true);
    expect(bridge.getTransport()).toBe('ws');
    expect(sockets).toHaveLength(1);
  });

  it('ignores a spoofed discord2Desktop object without isDesktop', async () => {
    const sockets = installMockWebSocket({ open: true });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = { nativeRequest: vi.fn() };
    expect(isDesktopApp()).toBe(false);
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 100, requireDesktop: true });
    await expect(bridge.connect()).resolves.toBe(false);
    expect(sockets).toHaveLength(0);
  });

  it('falls back to the Electron IPC bridge and relays its media events', async () => {
    installMockWebSocket({ open: false });
    let push: ((payload: unknown) => void) | null = null;
    const unsubscribe = vi.fn();
    const nativeRequest = vi.fn(async (req: { id: number; method: string }) => ({
      jsonrpc: '2.0',
      id: req.id,
      result: req.method === 'get_status' ? { connected: false } : { ok: true, method: req.method },
    }));
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      shell: 'electron',
      nativeRequest,
      onNativeEvent: (cb: (payload: unknown) => void) => {
        push = cb;
        return unsubscribe;
      },
    };

    const bridge = new NativeBridgeClient({ connectTimeoutMs: 20, requireDesktop: true });
    await expect(bridge.connect()).resolves.toBe(true);
    expect(bridge.getTransport()).toBe('ipc');

    await expect(bridge.setMicMuted(true)).resolves.toEqual({ ok: true, method: 'set_mic_muted' });
    expect(nativeRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ jsonrpc: '2.0', method: 'set_mic_muted', params: { muted: true } }),
    );

    const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
    bridge.onEvent((ev) => events.push(ev));
    push!({ event: 'deafened_changed', data: { deafened: true } });
    push!({ event: 'bridge_disconnected' });
    expect(events).toEqual([
      { event: 'deafened_changed', data: { deafened: true } },
      { event: 'bridge_disconnected' },
    ]);
    expect(bridge.isConnected()).toBe(false);
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('rejects IPC requests that return a JSON-RPC error', async () => {
    installMockWebSocket({ open: false });
    (window as unknown as { discord2Desktop: unknown }).discord2Desktop = {
      isDesktop: true,
      nativeRequest: async (req: { id: number; method: string }) =>
        req.method === 'get_status'
          ? { jsonrpc: '2.0', id: req.id, result: {} }
          : { jsonrpc: '2.0', id: req.id, error: { code: -1, message: 'sin micrófono' } },
    };
    const bridge = new NativeBridgeClient({ connectTimeoutMs: 20 });
    await bridge.connect();
    await expect(bridge.leaveRoom()).rejects.toThrow('sin micrófono');
  });
});

describe('nativeProtocolCompatibility', () => {
  it('accepts engines from the minimum up to the current protocol, and older engines without the field', () => {
    expect(NATIVE_PROTOCOL_MIN).toBeLessThanOrEqual(NATIVE_PROTOCOL_CURRENT);
    expect(nativeProtocolCompatibility({ protocol: NATIVE_PROTOCOL_CURRENT })).toBe('ok');
    expect(nativeProtocolCompatibility({ protocol: NATIVE_PROTOCOL_MIN })).toBe('ok');
    // Engines before protocol 1 report nothing: they count as 0.
    expect(nativeProtocolCompatibility({})).toBe(NATIVE_PROTOCOL_MIN > 0 ? 'outdated' : 'ok');
    expect(nativeProtocolCompatibility(null)).toBe('ok');
  });

  it('rejects engines below the minimum and flags newer ones without rejecting them', () => {
    expect(nativeProtocolCompatibility({ protocol: NATIVE_PROTOCOL_MIN - 1 })).toBe('outdated');
    expect(nativeProtocolCompatibility({ protocol: NATIVE_PROTOCOL_CURRENT + 1 })).toBe('newer');
    expect(nativeProtocolCompatibility({ protocol: Number.NaN })).toBe(NATIVE_PROTOCOL_MIN > 0 ? 'outdated' : 'ok');
  });
});
