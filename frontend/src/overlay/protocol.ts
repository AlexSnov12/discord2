/**
 * Contract between the web app and the desktop shell's overlay (docs/overlay.md).
 *
 * The shell (Electron) only hosts an empty transparent window that loads `/overlay` and relays
 * opaque `{ type, ... }` JSON messages between it and the main window. Everything else —
 * widgets, their data and their settings — is web code served by the server, so new widgets
 * never need a new desktop build.
 */

/** Oldest shell overlay API this web build can drive. */
export const OVERLAY_MIN_API = 1;

export type OverlayHotkeyName = 'toggle' | 'interact';

export interface OverlayDisplay {
  id: number;
  label: string;
  primary: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
}

export interface OverlayCapabilities {
  supported: boolean;
  /** 'yes' | 'borderless' (windowed / borderless fullscreen only) | 'maybe' | 'no' */
  overFullscreen: 'yes' | 'borderless' | 'maybe' | 'no';
  clickThrough: boolean;
  needsRestart: boolean;
  session?: string | null;
  kde?: boolean;
  /** 'wayland-needs-xwayland' | 'xprop-missing' | 'gamescope-experimental' | … */
  notes: string[];
}

export interface OverlayShellState {
  apiVersion: number;
  platform: string;
  enabled: boolean;
  running: boolean;
  visible: boolean;
  interactive: boolean;
  displayId: number | null;
  displays: OverlayDisplay[];
  hotkeys: Record<OverlayHotkeyName, string>;
  hotkeyErrors: OverlayHotkeyName[];
  capabilities: OverlayCapabilities;
  needsRestart: boolean;
}

export interface OverlayMessage {
  type: string;
  [key: string]: unknown;
}

type Unsubscribe = () => void;

/** `window.discord2Desktop.overlay` (main window). */
export interface OverlayHostApi {
  apiVersion: number;
  getState(): Promise<OverlayShellState>;
  setEnabled(enabled: boolean): Promise<OverlayShellState>;
  setDisplay(displayId: number | null): Promise<OverlayShellState>;
  setHotkeys(hotkeys: Partial<Record<OverlayHotkeyName, string>>): Promise<OverlayShellState>;
  setVisible(visible: boolean): Promise<OverlayShellState>;
  setInteractive(interactive: boolean): Promise<OverlayShellState>;
  relaunch(): void;
  post(message: OverlayMessage): void;
  onMessage(cb: (message: OverlayMessage) => void): Unsubscribe;
  onState(cb: (state: OverlayShellState) => void): Unsubscribe;
}

/** `window.discord2Overlay` (inside the overlay window only). */
export interface OverlayClientApi {
  apiVersion: number;
  platform: string;
  getState(): Promise<OverlayShellState>;
  setInteractive(interactive: boolean): Promise<OverlayShellState>;
  setVisible(visible: boolean): Promise<OverlayShellState>;
  post(message: OverlayMessage): void;
  onMessage(cb: (message: OverlayMessage) => void): Unsubscribe;
  onState(cb: (state: OverlayShellState) => void): Unsubscribe;
  onHotkey(cb: (name: OverlayHotkeyName) => void): Unsubscribe;
  /**
   * Shell API v2 (desktop 2.5.1): whether any widget draws something. With `false` the shell
   * hides the window outside edit mode. Missing on older shells (feature-detect).
   */
  setContentVisible?(hasContent: boolean): void;
}

/**
 * Messages (all carried by the shell's opaque relay):
 *  * main → overlay `{ type: 'feed', topic, data }`: latest snapshot of a topic (`null` = none).
 *  * main → overlay `{ type: 'event', topic, data }`: one-off event (e.g. a reaction).
 *  * overlay → main `{ type: 'hello' }`: the page (re)loaded; the main window resends snapshots.
 */
export const MSG_FEED = 'feed';
export const MSG_EVENT = 'event';
export const MSG_HELLO = 'hello';

export type OverlayHostStatus =
  | { kind: 'none' }
  | { kind: 'outdated'; apiVersion: number }
  | { kind: 'ok'; api: OverlayHostApi };

export function getOverlayHostStatus(win: unknown = typeof window !== 'undefined' ? window : undefined): OverlayHostStatus {
  const desktop = (win as { discord2Desktop?: { isDesktop?: boolean; overlay?: OverlayHostApi } } | undefined)
    ?.discord2Desktop;
  if (!desktop?.isDesktop) return { kind: 'none' };
  const api = desktop.overlay;
  if (!api || typeof api.apiVersion !== 'number') return { kind: 'outdated', apiVersion: 0 };
  if (api.apiVersion < OVERLAY_MIN_API) return { kind: 'outdated', apiVersion: api.apiVersion };
  return { kind: 'ok', api };
}

export function getOverlayClient(win: unknown = typeof window !== 'undefined' ? window : undefined): OverlayClientApi | null {
  const api = (win as { discord2Overlay?: OverlayClientApi } | undefined)?.discord2Overlay;
  if (!api || typeof api.apiVersion !== 'number' || api.apiVersion < OVERLAY_MIN_API) return null;
  return api;
}

export const OVERLAY_PATH = '/overlay';

export function isOverlayPage(pathname: string = typeof location !== 'undefined' ? location.pathname : ''): boolean {
  return pathname === OVERLAY_PATH;
}
