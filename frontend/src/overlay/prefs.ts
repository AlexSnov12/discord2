/**
 * Per-widget overlay preferences (enabled, position, opacity, size), stored per browser profile
 * in `localStorage` `discord2.overlay`. The main window and the overlay window share the origin
 * and the session, so both read the same value and the `storage` event keeps them in sync.
 */

export const OVERLAY_PREFS_KEY = 'discord2.overlay';

export type OverlayWidgetSize = 's' | 'm' | 'l';

export interface OverlayWidgetPrefs {
  enabled: boolean;
  /** Anchor point as a fraction of the screen (0…1); the widget never leaves the screen. */
  x: number;
  y: number;
  /** 0.3 … 1 */
  opacity: number;
  size: OverlayWidgetSize;
}

export interface OverlayPrefs {
  widgets: Record<string, OverlayWidgetPrefs>;
}

export const SIZE_SCALE: Record<OverlayWidgetSize, number> = { s: 0.85, m: 1, l: 1.25 };

const clamp = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

export function normalizeWidgetPrefs(raw: unknown, defaults: OverlayWidgetPrefs): OverlayWidgetPrefs {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : defaults.enabled,
    x: clamp(o.x, 0, 1, defaults.x),
    y: clamp(o.y, 0, 1, defaults.y),
    opacity: clamp(o.opacity, 0.3, 1, defaults.opacity),
    size: o.size === 's' || o.size === 'm' || o.size === 'l' ? o.size : defaults.size,
  };
}

let cache: OverlayPrefs | null = null;
const listeners = new Set<() => void>();

function read(): OverlayPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(OVERLAY_PREFS_KEY) ?? 'null') as unknown;
    const widgets =
      raw && typeof raw === 'object' && (raw as { widgets?: unknown }).widgets &&
      typeof (raw as { widgets: unknown }).widgets === 'object'
        ? ((raw as { widgets: Record<string, OverlayWidgetPrefs> }).widgets)
        : {};
    return { widgets };
  } catch {
    return { widgets: {} };
  }
}

export function getOverlayPrefs(): OverlayPrefs {
  if (!cache) cache = read();
  return cache;
}

export function subscribeOverlayPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const l of listeners) l();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== OVERLAY_PREFS_KEY && e.key !== null) return;
    cache = read();
    notify();
  });
}

/** Effective prefs of one widget (stored values over the widget's defaults). */
export function widgetPrefs(prefs: OverlayPrefs, id: string, defaults: OverlayWidgetPrefs): OverlayWidgetPrefs {
  return normalizeWidgetPrefs(prefs.widgets[id], defaults);
}

export function setWidgetPrefs(id: string, defaults: OverlayWidgetPrefs, patch: Partial<OverlayWidgetPrefs>): void {
  const current = getOverlayPrefs();
  const next: OverlayPrefs = {
    widgets: { ...current.widgets, [id]: normalizeWidgetPrefs({ ...widgetPrefs(current, id, defaults), ...patch }, defaults) },
  };
  cache = next;
  try {
    localStorage.setItem(OVERLAY_PREFS_KEY, JSON.stringify(next));
  } catch {
    // storage full or blocked: keep the in-memory value
  }
  notify();
}

export function resetOverlayPrefsCacheForTests(): void {
  cache = null;
}
