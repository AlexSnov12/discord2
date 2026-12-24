import { getDesktopApi } from './nativeBridge.js';

/**
 * Extras of the desktop shell (`desktop/src/voiceShell.js`, `preload.js`). On browsers, Android and
 * older shells every function is a no-op, so callers never need to check.
 */

export type PowerState = 'suspend' | 'resume';

/** `cb('suspend' | 'resume')` when the machine sleeps or wakes. Returns an unsubscribe function. */
export function onDesktopPower(cb: (state: PowerState) => void): () => void {
  const api = getDesktopApi();
  if (!api || typeof api.onPower !== 'function') return () => undefined;
  return api.onPower((payload) => {
    const state = (payload as { state?: unknown } | null)?.state;
    if (state === 'suspend' || state === 'resume') cb(state);
  });
}

/** Brings the desktop window to the front (also from the tray); false outside the desktop app. */
export function showDesktopWindow(): boolean {
  const api = getDesktopApi();
  if (!api || typeof api.showWindow !== 'function') return false;
  api.showWindow();
  return true;
}

/** Unread messages on the taskbar / dock icon (0 clears it). */
export function setDesktopBadge(count: number): void {
  try {
    getDesktopApi()?.setBadge?.(Math.max(0, Math.floor(count)));
  } catch {
    // older shell
  }
}

export interface VoiceHotkeys {
  /** Electron accelerators; '' = none. */
  mute: string;
  deafen: string;
}

/** None by default: a global shortcut takes the keys away from every other app while in a call. */
export const DEFAULT_VOICE_HOTKEYS: VoiceHotkeys = { mute: '', deafen: '' };

/** True when this shell can register the global mute / deafen shortcuts. */
export function hasDesktopVoiceHotkeys(): boolean {
  return typeof getDesktopApi()?.setVoiceHotkeys === 'function';
}

/**
 * Registers the shortcuts (null drops them). Resolves which ones are active, or null outside the
 * desktop app.
 */
export async function setDesktopVoiceHotkeys(
  hotkeys: VoiceHotkeys | null,
): Promise<{ mute: boolean; deafen: boolean } | null> {
  const api = getDesktopApi();
  if (!api || typeof api.setVoiceHotkeys !== 'function') return null;
  try {
    const res = (await api.setVoiceHotkeys(hotkeys)) as { mute?: unknown; deafen?: unknown } | null;
    return { mute: res?.mute === true, deafen: res?.deafen === true };
  } catch {
    return null;
  }
}

/** `cb('mute' | 'deafen')` when a voice shortcut is pressed. Returns an unsubscribe function. */
export function onDesktopVoiceHotkey(cb: (name: keyof VoiceHotkeys) => void): () => void {
  const api = getDesktopApi();
  if (!api || typeof api.onVoiceHotkey !== 'function') return () => undefined;
  return api.onVoiceHotkey((name) => {
    if (name === 'mute' || name === 'deafen') cb(name);
  });
}

const HOTKEYS_KEY = 'discord2.voiceHotkeys';

export function loadVoiceHotkeys(): VoiceHotkeys {
  try {
    const raw = JSON.parse(localStorage.getItem(HOTKEYS_KEY) ?? 'null') as Partial<VoiceHotkeys> | null;
    return {
      mute: typeof raw?.mute === 'string' ? raw.mute : DEFAULT_VOICE_HOTKEYS.mute,
      deafen: typeof raw?.deafen === 'string' ? raw.deafen : DEFAULT_VOICE_HOTKEYS.deafen,
    };
  } catch {
    return { ...DEFAULT_VOICE_HOTKEYS };
  }
}

const hotkeyListeners = new Set<() => void>();

export function saveVoiceHotkeys(next: VoiceHotkeys): void {
  try {
    localStorage.setItem(HOTKEYS_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable
  }
  hotkeyListeners.forEach((l) => l());
}

export function subscribeVoiceHotkeys(listener: () => void): () => void {
  hotkeyListeners.add(listener);
  return () => hotkeyListeners.delete(listener);
}

export interface DesktopAutostart {
  /** This shell and system can start the app at login (Windows, or the Linux AppImage). */
  supported: boolean;
  enabled: boolean;
}

function parseAutostart(raw: unknown): DesktopAutostart | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { supported?: unknown; enabled?: unknown };
  return { supported: r.supported === true, enabled: r.enabled === true };
}

/** «Iniciar con el sistema» state, or null outside the desktop app (or on an older shell). */
export async function getDesktopAutostart(): Promise<DesktopAutostart | null> {
  const api = getDesktopApi()?.autostart;
  if (!api || typeof api.get !== 'function') return null;
  try {
    return parseAutostart(await api.get());
  } catch {
    return null;
  }
}

/** Turns «Iniciar con el sistema» on or off; resolves the resulting state (null if unavailable). */
export async function setDesktopAutostart(on: boolean): Promise<DesktopAutostart | null> {
  const api = getDesktopApi()?.autostart;
  if (!api || typeof api.set !== 'function') return null;
  try {
    return parseAutostart(await api.set(on));
  } catch {
    return null;
  }
}
