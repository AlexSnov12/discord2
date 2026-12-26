import { VOICE_MAX_GAIN } from './volumeCurve.js';
import { NOISE_INTENSITY_DB, type NoiseIntensity } from './voiceCleaner.js';

const clampGain = (v: number) =>
  Number.isFinite(v) ? Math.min(VOICE_MAX_GAIN, Math.max(0, v)) : 1;

/**
 * Transparent bridge between the React UI and the local `discord2-native-client`
 * media engine.
 *
 * Transport priority:
 *  0. Electron shell: its IPC bridge first (the shell authenticates with the engine; the engine
 *     refuses unauthenticated WebSockets since 2.6.0).
 *  1. JSON-RPC 2.0 over `ws://127.0.0.1:47821` (older shells and opted-in external browsers).
 *  2. Desktop IPC fallback when the page refuses the loopback WebSocket:
 *     - Electron shell: `window.discord2Desktop.nativeRequest()` (see `desktop/src/preload.js`).
 *     - Legacy Tauri shell: `__TAURI_INTERNALS__.invoke('native_ipc_request', ...)`, kept so
 *       older installed AppImages keep working against an updated server.
 *
 * If neither transport answers within a short timeout, `connect()` resolves `false` and the
 * UI keeps using the regular browser WebRTC flow.
 */

export const NATIVE_BRIDGE_URL = 'ws://127.0.0.1:47821';
/** Legacy Tauri shell command / event (pre-Electron AppImages). */
export const NATIVE_TAURI_COMMAND = 'native_ipc_request';
export const NATIVE_TAURI_EVENT = 'native_media_event';
/** Timeout for `start_screen_share`: covers the OS portal source picker (native side gives up at 60 s). */
export const SCREEN_SHARE_REQUEST_TIMEOUT_MS = 65_000;

export interface NativeAudioDevice {
  id: string;
  name: string;
  is_default?: boolean;
}

export interface NativeDeviceList {
  inputs: NativeAudioDevice[];
  outputs: NativeAudioDevice[];
}

export interface NativeCaptureSource {
  id: string;
  title: string;
  kind: string;
  thumbnailUrl?: string;
}

export interface DesktopCaptureThumbnail {
  id: string;
  windowId?: string | null;
  displayIndex?: number | null;
  name: string;
  displayId?: string;
  thumbnailDataUrl?: string;
}

export interface NativeScreenShareOptions {
  fps?: number;
  width?: number;
  height?: number;
  bitrate_bps?: number;
  source_id?: string;
  show_cursor?: boolean;
  include_system_audio?: boolean;
  include_application_audio?: boolean;
  /** `motion` favours framerate (games), `detail` favours sharpness (text/UI). */
  content_hint?: 'motion' | 'detail';
  /** Still preview frames over the bridge; not needed when the UI receives WebRTC video. */
  preview_frames?: boolean;
  /** Linux: forget the screen the portal remembered and show its dialog again (engine 2.12+). */
  choose_source?: boolean;
}

export interface NativeAudioSettings {
  input_device_id?: string;
  output_device_id?: string;
  rnnoise_enabled?: boolean;
  /** Model of the AI noise suppression (engines before 2.8.2 ignore it and use RNNoise). */
  ai_noise_model?: 'deepfilter' | 'rnnoise';
  /** Attenuation limit of the AI suppression, dB (older engines ignore it). */
  ai_attenuation_db?: number;
  stereo_music_mode?: boolean;
  voice_filters?: { noise_suppression: boolean; high_pass: boolean; gate: boolean; clarity: boolean };
}

/** `start_screen_share` failed because the chosen window/screen no longer exists. */
export function isCaptureSourceGone(message: string): boolean {
  return /not found|no longer|closed|disconnected/i.test(message);
}

/**
 * Full native audio settings from the saved preferences. Device ids are always sent: an empty
 * string means "system default" to the engine, while an omitted field means "keep the current
 * device" (which used to leave the previous microphone active after choosing «Predeterminado»).
 */
export function toNativeAudioSettings(settings: {
  inputDeviceId: string;
  outputDeviceId: string;
  rnnoiseEnabled: boolean;
  aiNoiseModel?: 'deepfilter' | 'rnnoise';
  noiseIntensity?: NoiseIntensity;
  stereoMusicMode: boolean;
  noiseSuppression?: boolean;
  voiceHighPass?: boolean;
  voiceGate?: boolean;
  voiceClarity?: boolean;
}): Required<NativeAudioSettings> {
  return {
    input_device_id: settings.inputDeviceId || '',
    output_device_id: settings.outputDeviceId || '',
    rnnoise_enabled: settings.rnnoiseEnabled,
    ai_noise_model: settings.aiNoiseModel ?? 'deepfilter',
    ai_attenuation_db: NOISE_INTENSITY_DB[settings.noiseIntensity ?? 'media'],
    stereo_music_mode: settings.stereoMusicMode,
    voice_filters: {
      noise_suppression: settings.noiseSuppression ?? true,
      high_pass: settings.voiceHighPass ?? true,
      gate: settings.voiceGate ?? true,
      clarity: settings.voiceClarity ?? false,
    },
  };
}

/** Room participant as reported by the native engine (`ParticipantInfo`). */
export interface NativeParticipant {
  identity: string;
  name: string;
  is_local: boolean;
  mic_muted: boolean;
  screen_sharing: boolean;
}

export interface NativeStatus {
  /** Engine build (`ENGINE_VERSION`); engines older than protocol 1 omit it. */
  engine_version?: string;
  /** IPC contract version (`IPC_PROTOCOL_VERSION`); missing = older engine = 0. */
  protocol?: number;
  connected: boolean;
  room?: string | null;
  mic_muted?: boolean;
  deafened?: boolean;
  screen_sharing?: boolean;
  local_identity?: string | null;
  participants?: NativeParticipant[];
  /** Protocol 2: `false` while no microphone opens (listen-only, the engine keeps retrying). */
  mic_available?: boolean;
  /** Protocol 2: `false` while no speaker opens (the engine keeps retrying). */
  output_available?: boolean;
}

/**
 * IPC protocol this UI is written for: `IPC_PROTOCOL_VERSION` in
 * `native-client/src/livekit_client.rs`. Bump both together.
 */
export const NATIVE_PROTOCOL_CURRENT = 2;
/**
 * Oldest engine protocol this UI can still drive. The UI comes from the server and the
 * engine from the installed desktop app, so an older engine is the normal case after a
 * server update: raise this only when the UI starts *depending* on something older
 * engines lack (a new required method or a changed parameter). Protocols 1 and 2 only
 * added fields and events (2: `mic_available`/`output_available` and the device states
 * `opened`/`unavailable`), so engines without the field (0) still work.
 */
export const NATIVE_PROTOCOL_MIN = 0;

/** Message shown when the installed app's engine is too old for this UI. */
export const NATIVE_ENGINE_OUTDATED_MESSAGE =
  'Actualiza la app de escritorio: su motor de voz es demasiado antiguo para esta versión del servidor. ' +
  'Mientras tanto, la voz va por el navegador integrado.';

/**
 * Whether this UI can use an engine that reported `status`:
 * - `outdated`: protocol below {@link NATIVE_PROTOCOL_MIN} → do not use the engine;
 * - `newer`: protocol above {@link NATIVE_PROTOCOL_CURRENT} (the server's UI is behind
 *   the app) → use it, engines keep older methods working;
 * - `ok` otherwise, also when the status could not be read (same as before the check).
 */
export function nativeProtocolCompatibility(
  status: Pick<NativeStatus, 'protocol'> | null | undefined,
): 'ok' | 'outdated' | 'newer' {
  if (!status) return 'ok';
  const raw = status.protocol;
  const protocol = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  if (protocol < NATIVE_PROTOCOL_MIN) return 'outdated';
  if (protocol > NATIVE_PROTOCOL_CURRENT) return 'newer';
  return 'ok';
}

/**
 * Validates the `participants` payload of `participants_changed` / `get_status`.
 * Drops malformed entries and viewer sessions; never throws.
 */
export function parseNativeParticipants(raw: unknown): NativeParticipant[] {
  if (!Array.isArray(raw)) return [];
  const out: NativeParticipant[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    if (typeof p.identity !== 'string' || !p.identity || p.identity.endsWith('-viewer')) continue;
    out.push({
      identity: p.identity,
      name: typeof p.name === 'string' && p.name.trim() ? p.name : p.identity,
      is_local: p.is_local === true,
      mic_muted: p.mic_muted === true,
      screen_sharing: p.screen_sharing === true,
    });
  }
  return out;
}

/**
 * Normalized media event emitted by the native engine (`MediaEvent` serialized with
 * `#[serde(tag = "event", content = "data", rename_all = "snake_case")]`).
 *
 * The bridge itself also emits `{ event: 'bridge_disconnected' }` when the transport drops.
 */
export interface NativeBridgeEvent {
  event: string;
  data?: Record<string, unknown>;
}

export type NativeBridgeEventHandler = (ev: NativeBridgeEvent) => void;

interface TauriInternals {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  transformCallback?: (cb: (payload: unknown) => void, once?: boolean) => number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** API exposed by the Electron shell's preload script (`desktop/src/preload.js`). */
export interface DesktopShellApi {
  isDesktop?: boolean;
  shell?: string;
  platform?: string;
  nativeRequest?: (request: unknown) => Promise<unknown>;
  onNativeEvent?: (cb: (payload: unknown) => void) => () => void;
  /** Diagnostic events of the shell (updater…) for the server's logs (desktop/src/diagEvents.js). */
  onDiagEvent?: (cb: (event: unknown) => void) => () => void;
  getCaptureThumbnails?: () => Promise<DesktopCaptureThumbnail[]>;
  openServerSetup?: () => void;
  getDeviceInfo?: () => Promise<DesktopDeviceInfo | null>;
  onWindowVisibility?: (cb: (payload: unknown) => void) => () => void;
  getWindowVisibility?: () => Promise<unknown>;
  /** Shell 2.12+ (`desktopShell.ts`): sleep/wake, taskbar badge and voice shortcuts. */
  onPower?: (cb: (payload: unknown) => void) => () => void;
  setBadge?: (count: number) => void;
  showWindow?: () => void;
  setVoiceHotkeys?: (hotkeys: { mute: string; deafen: string } | null) => Promise<unknown>;
  onVoiceHotkey?: (cb: (payload: unknown) => void) => () => void;
  /** Shell 2.12+: keep the display on while a stream or the cinema is on screen (`screenWakeLock.ts`). */
  setKeepAwake?: (on: boolean) => void;
  /** Shell 2.12+: «Iniciar con el sistema» (`desktopShell.ts`). */
  autostart?: {
    get: () => Promise<unknown>;
    set: (on: boolean) => Promise<unknown>;
  };
}

/** The machine the desktop shell runs on (`desktop/src/deviceInfo.js`). */
export interface DesktopDeviceInfo {
  platform: string;
  vendor: string;
  product: string;
  /** Steam Deck model from the DMI strings, or null on any other machine. */
  steamDeck: 'lcd' | 'oled' | null;
}

/** Desktop-shell IPC transport (Electron preload or legacy Tauri). */
interface HostIpc {
  invoke: (request: Record<string, unknown>) => Promise<unknown>;
  /** Subscribes to native media events; resolves an unsubscribe function (or null). */
  listen: (cb: (payload: unknown) => void) => Promise<(() => void) | null>;
}

type Transport = 'ws' | 'ipc' | null;

export interface NativeBridgeOptions {
  url?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * When true, only connect when running inside the desktop app (Electron preload API or
   * legacy Tauri) or explicitly opted in (`?native=1` / `localStorage.discord2_native_bridge=1`),
   * preventing an external browser on the same host from hijacking the desktop app's
   * engine on `ws://127.0.0.1:47821`.
   */
  requireDesktop?: boolean;
}

export function getDesktopApi(): DesktopShellApi | null {
  if (typeof window === 'undefined') return null;
  const api = (window as unknown as { discord2Desktop?: DesktopShellApi }).discord2Desktop;
  return api && api.isDesktop === true ? api : null;
}

/** True when the UI runs inside the Discord 2 desktop app (Electron, or legacy Tauri). */
export function isDesktopApp(): boolean {
  return getDesktopApi() !== null || getTauriInternals() !== null;
}

export function isLinuxDesktop(): boolean {
  return getDesktopApi()?.platform === 'linux';
}

export function isWindowsDesktop(): boolean {
  return getDesktopApi()?.platform === 'win32';
}

/**
 * Fetches screen/window thumbnails from the Electron shell (`desktopCapturer`) when
 * available. Resolves `[]` on older shells or external browsers.
 */
export async function getDesktopCaptureThumbnails(): Promise<DesktopCaptureThumbnail[]> {
  const desktop = getDesktopApi();
  if (!desktop || typeof desktop.getCaptureThumbnails !== 'function') return [];
  try {
    const res = await desktop.getCaptureThumbnails();
    return Array.isArray(res) ? res : [];
  } catch {
    return [];
  }
}

/**
 * Calls `cb(visible)` whenever the desktop window is hidden (tray), minimized or shown
 * again. The page's own `document.visibilityState` cannot tell: the shell disables
 * background throttling. Returns an unsubscribe function (a no-op in browsers and older
 * shells, where the window counts as always visible).
 */
export function onDesktopWindowVisibility(cb: (visible: boolean) => void): () => void {
  const desktop = getDesktopApi();
  if (!desktop || typeof desktop.onWindowVisibility !== 'function') return () => undefined;
  return desktop.onWindowVisibility((payload) => {
    const visible = (payload as { visible?: unknown } | null)?.visible;
    if (typeof visible === 'boolean') cb(visible);
  });
}

/** Initial visibility for pages that load after the shell has hidden its window. */
export async function getDesktopWindowVisibility(): Promise<boolean | null> {
  try {
    const payload = await getDesktopApi()?.getWindowVisibility?.();
    const visible = (payload as { visible?: unknown } | null)?.visible;
    return typeof visible === 'boolean' ? visible : null;
  } catch {
    return null;
  }
}

/**
 * Hardware of the machine running the desktop app, or null (browser, older shells, errors).
 */
export async function getDesktopDeviceInfo(): Promise<DesktopDeviceInfo | null> {
  const desktop = getDesktopApi();
  if (!desktop || typeof desktop.getDeviceInfo !== 'function') return null;
  try {
    const info = await desktop.getDeviceInfo();
    if (!info || typeof info !== 'object') return null;
    const steamDeck = info.steamDeck === 'lcd' || info.steamDeck === 'oled' ? info.steamDeck : null;
    return {
      platform: typeof info.platform === 'string' ? info.platform : '',
      vendor: typeof info.vendor === 'string' ? info.vendor : '',
      product: typeof info.product === 'string' ? info.product : '',
      steamDeck,
    };
  } catch {
    return null;
  }
}

function getTauriInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  return internals && typeof internals.invoke === 'function' ? internals : null;
}

function getHostIpc(): HostIpc | null {
  const desktop = getDesktopApi();
  if (desktop && typeof desktop.nativeRequest === 'function') {
    const nativeRequest = desktop.nativeRequest;
    return {
      invoke: (request) => nativeRequest(request),
      listen: async (cb) =>
        typeof desktop.onNativeEvent === 'function' ? desktop.onNativeEvent(cb) : null,
    };
  }
  const tauri = getTauriInternals();
  if (tauri) {
    return {
      invoke: (request) => tauri.invoke(NATIVE_TAURI_COMMAND, { request }),
      listen: async (cb) => {
        if (typeof tauri.transformCallback !== 'function') return null;
        const handler = tauri.transformCallback(cb);
        const eventId = await tauri.invoke('plugin:event|listen', {
          event: NATIVE_TAURI_EVENT,
          target: { kind: 'Any' },
          handler,
        });
        return () => {
          void tauri
            .invoke('plugin:event|unlisten', { event: NATIVE_TAURI_EVENT, eventId })
            .catch(() => undefined);
        };
      },
    };
  }
  return null;
}

function isNativeBridgeOptIn(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('native') === '1') return true;
    if (window.localStorage?.getItem('discord2_native_bridge') === '1') return true;
  } catch {
    // ignore storage/URL errors in restricted contexts
  }
  return false;
}

function normalizeEvent(raw: unknown): NativeBridgeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  // Tauri event envelope: { event, payload }
  if ('payload' in obj && obj.payload && typeof obj.payload === 'object') {
    return normalizeEvent(obj.payload);
  }
  // JSON-RPC notification: { method: 'media_event', params: { event, data } }
  if (obj.method === 'media_event') {
    return normalizeEvent(obj.params);
  }
  if (typeof obj.event === 'string') {
    const data =
      obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : undefined;
    return { event: obj.event, ...(data ? { data } : {}) };
  }
  return null;
}

export class NativeBridgeClient {
  private readonly url: string;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly requireDesktop: boolean;
  private socket: WebSocket | null = null;
  private transport: Transport = null;
  private connecting: Promise<boolean> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private handlers = new Set<NativeBridgeEventHandler>();
  private ipcUnlisten: (() => void) | null = null;

  constructor(opts: NativeBridgeOptions = {}) {
    this.url = opts.url ?? NATIVE_BRIDGE_URL;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 600;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.requireDesktop = opts.requireDesktop ?? false;
  }

  isConnected(): boolean {
    return this.transport !== null;
  }

  getTransport(): Transport {
    return this.transport;
  }

  /** Attempts to reach the native client. Never rejects; resolves `false` if unavailable. */
  connect(): Promise<boolean> {
    if (this.transport) return Promise.resolve(true);
    if (this.requireDesktop && !isDesktopApp() && !isNativeBridgeOptIn()) {
      return Promise.resolve(false);
    }
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        // Inside the Electron shell go through its IPC first: the shell authenticates with the
        // engine (launch secret + challenge/response, `desktop/src/ipcAuth.js`) and the engine
        // refuses unauthenticated loopback WebSockets. The direct ws:// path stays for older
        // shells and for external browsers talking to an engine run in insecure test mode.
        if (getDesktopApi()?.nativeRequest && (await this.connectHostIpc())) {
          this.transport = 'ipc';
          return true;
        }
        if (await this.connectWebSocket()) {
          this.transport = 'ws';
          return true;
        }
        if (await this.connectHostIpc()) {
          this.transport = 'ipc';
          return true;
        }
        return false;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  /** Closes the transport (does not leave the native room). */
  disconnect(): void {
    const sock = this.socket;
    this.socket = null;
    this.transport = null;
    this.ipcUnlisten?.();
    this.ipcUnlisten = null;
    this.rejectAllPending(new Error('Puente nativo cerrado'));
    if (sock) {
      sock.onclose = null;
      sock.onmessage = null;
      sock.onerror = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
  }

  onEvent(cb: NativeBridgeEventHandler): () => void {
    this.handlers.add(cb);
    return () => {
      this.handlers.delete(cb);
    };
  }

  getStatus(): Promise<NativeStatus> {
    return this.request<NativeStatus>('get_status');
  }

  joinRoom(url: string, token: string): Promise<unknown> {
    return this.request('join_room', { url, token });
  }

  leaveRoom(): Promise<unknown> {
    return this.request('leave_room');
  }

  setMicMuted(muted: boolean): Promise<unknown> {
    return this.request('set_mic_muted', { muted });
  }

  setDeafened(deafened: boolean): Promise<unknown> {
    return this.request('set_deafened', { deafened });
  }

  /** Linear gain for one person (1 = unity, up to {@link VOICE_MAX_GAIN} for the boost zone). */
  setParticipantVolume(identity: string, volume: number): Promise<unknown> {
    return this.request('set_participant_volume', {
      identity,
      volume: clampGain(volume),
    });
  }

  /** Linear gain of one person's stream (screen share) audio, separate from the voice. */
  setStreamVolume(identity: string, volume: number): Promise<unknown> {
    return this.request('set_stream_volume', { identity, volume: clampGain(volume) });
  }

  /** General linear gain of all voices (stream audio has its own volumes). */
  setVoiceVolume(volume: number): Promise<unknown> {
    return this.request('set_voice_volume', { volume: clampGain(volume) });
  }

  /** Linear gain of your own microphone (what the others hear). */
  setInputGain(gain: number): Promise<unknown> {
    return this.request('set_input_gain', { volume: clampGain(gain) });
  }

  /** Microphone peak level (0..1) since the previous call. */
  async getInputLevel(): Promise<number> {
    const res = (await this.request<{ level?: unknown }>('get_input_level')) ?? {};
    return typeof res.level === 'number' && Number.isFinite(res.level) ? Math.min(1, Math.max(0, res.level)) : 0;
  }

  /** Per-voice automatic leveling ("igualar volumen de voces"). */
  setVoiceLeveling(enabled: boolean): Promise<unknown> {
    return this.request('set_voice_leveling', { enabled });
  }

  setParticipantMuted(identity: string, muted: boolean): Promise<unknown> {
    return this.request('set_participant_muted', { identity, muted });
  }

  /**
   * Identities whose screen share is hidden (closed) in the UI: the engine does not
   * download their stream audio, like Discord, which only plays a stream you watch.
   */
  setHiddenScreenShares(identities: string[]): Promise<unknown> {
    return this.request('set_hidden_screen_shares', { identities });
  }

  setScreenPreviewVisible(visible: boolean): Promise<unknown> {
    return this.request('set_screen_preview_visible', { visible });
  }

  startScreenShare(opts: NativeScreenShareOptions = {}): Promise<{ audio_active?: boolean } | undefined> {
    // The user may need time to pick a screen/window in the OS portal dialog.
    return this.request('start_screen_share', { ...opts }, SCREEN_SHARE_REQUEST_TIMEOUT_MS);
  }

  stopScreenShare(): Promise<unknown> {
    return this.request('stop_screen_share');
  }

  async listDevices(): Promise<NativeDeviceList> {
    const res = (await this.request<Partial<NativeDeviceList>>('list_devices')) ?? {};
    return {
      inputs: Array.isArray(res.inputs) ? res.inputs : [],
      outputs: Array.isArray(res.outputs) ? res.outputs : [],
    };
  }

  async listCaptureSources(): Promise<NativeCaptureSource[]> {
    const res = (await this.request<{ sources?: NativeCaptureSource[] }>('list_capture_sources')) ?? {};
    return Array.isArray(res.sources) ? res.sources : [];
  }

  setAudioSettings(settings: NativeAudioSettings): Promise<unknown> {
    return this.request('set_audio_settings', { ...settings });
  }

  /** Sends a JSON-RPC request over the active transport. */
  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    if (!this.transport) {
      throw new Error('Cliente nativo no conectado');
    }
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };

    if (this.transport === 'ipc') {
      const host = getHostIpc();
      if (!host) {
        this.handleTransportLost();
        throw new Error('Cliente nativo no conectado');
      }
      const raw = await host.invoke(payload);
      return this.unwrapResponse<T>(typeof raw === 'string' ? safeParse(raw) : raw);
    }

    const sock = this.socket;
    if (!sock || sock.readyState !== 1) {
      this.handleTransportLost();
      throw new Error('Cliente nativo no conectado');
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Tiempo de espera agotado en ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        sock.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private unwrapResponse<T>(raw: unknown): T {
    if (raw && typeof raw === 'object') {
      const obj = raw as { result?: unknown; error?: { message?: string } | null };
      if (obj.error) {
        throw new Error(obj.error.message || 'Error del cliente nativo');
      }
      if ('result' in obj) return obj.result as T;
    }
    return raw as T;
  }

  private connectWebSocket(): Promise<boolean> {
    const WS = typeof WebSocket !== 'undefined' ? WebSocket : undefined;
    if (!WS) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let sock: WebSocket;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          try {
            sock.onopen = null;
            sock.onerror = null;
            sock.onclose = null;
            sock.close();
          } catch {
            // ignore
          }
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), this.connectTimeoutMs);

      try {
        sock = new WS(this.url);
      } catch {
        clearTimeout(timer);
        settled = true;
        resolve(false);
        return;
      }

      sock.onopen = () => {
        if (settled) return;
        this.socket = sock;
        sock.onmessage = (e: MessageEvent) => this.handleMessage(e.data);
        sock.onclose = () => {
          if (this.socket === sock) this.handleTransportLost();
        };
        sock.onerror = () => undefined;
        finish(true);
      };
      sock.onerror = () => finish(false);
      sock.onclose = () => finish(false);
    });
  }

  private async connectHostIpc(): Promise<boolean> {
    const host = getHostIpc();
    if (!host) return false;
    try {
      const raw = await withTimeout(
        host.invoke({ jsonrpc: '2.0', id: this.nextId++, method: 'get_status', params: {} }),
        this.connectTimeoutMs * 3,
      );
      this.unwrapResponse(typeof raw === 'string' ? safeParse(raw) : raw);
    } catch {
      return false;
    }

    try {
      this.ipcUnlisten = await host.listen((payload) => {
        const ev = normalizeEvent(payload);
        if (ev?.event === 'bridge_disconnected') {
          this.handleTransportLost();
          return;
        }
        this.emit(ev);
      });
    } catch {
      // Events are optional; control commands still work.
    }
    return true;
  }

  private handleMessage(data: unknown): void {
    const parsed = typeof data === 'string' ? safeParse(data) : data;
    if (!parsed || typeof parsed !== 'object') return;
    const obj = parsed as { id?: unknown; result?: unknown; error?: { message?: string } | null };

    if (typeof obj.id === 'number' && this.pending.has(obj.id)) {
      const pending = this.pending.get(obj.id)!;
      this.pending.delete(obj.id);
      clearTimeout(pending.timer);
      if (obj.error) {
        pending.reject(new Error(obj.error.message || 'Error del cliente nativo'));
      } else {
        pending.resolve(obj.result);
      }
      return;
    }

    this.emit(normalizeEvent(parsed));
  }

  private emit(ev: NativeBridgeEvent | null): void {
    if (!ev) return;
    for (const handler of Array.from(this.handlers)) {
      try {
        handler(ev);
      } catch {
        // A faulty handler must not break the bridge.
      }
    }
  }

  private handleTransportLost(): void {
    if (!this.transport && !this.socket) return;
    this.socket = null;
    this.transport = null;
    this.ipcUnlisten?.();
    this.ipcUnlisten = null;
    this.rejectAllPending(new Error('Se perdió la conexión con el cliente nativo'));
    this.emit({ event: 'bridge_disconnected' });
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Returns true if a LiveKit participant is a viewer-only session (`*-viewer`). */
export function isViewerParticipant(p: { identity?: string; metadata?: string | null }): boolean {
  if (p.identity?.endsWith('-viewer')) return true;
  if (p.metadata) {
    try {
      const meta = JSON.parse(p.metadata) as { isViewer?: unknown };
      return meta?.isViewer === true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Shared singleton used by the UI. */
export const nativeBridge = new NativeBridgeClient({ requireDesktop: true });
