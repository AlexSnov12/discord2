import { useSyncExternalStore } from 'react';

/**
 * Visible brand: the app is called «Concord» everywhere (fixed); the admin only edits the tagline.
 * Internally the project is still «Discord 2»; that name must not reach the UI.
 *
 * The server is the source of truth (`GET /api/brand`, live `brand:updated` over WS). The last
 * value seen is cached in localStorage only so the first paint does not flash the default.
 */
export const APP_NAME = 'Concord';

export interface Brand {
  tagline: string;
}

export const DEFAULT_BRAND: Readonly<Brand> = Object.freeze({ tagline: 'Esta vez es personal' });
/** Same limit as the backend (`backend/src/brand.ts`). */
export const BRAND_TAGLINE_MAX = 60;
const TITLE_SUFFIX = 'Voz, video y actividades con amigos';
const CACHE_KEY = 'discord2.brand';

/** Taglines longer than this get the smaller type step (`brand-tagline-long`). */
export const BRAND_TAGLINE_LONG = 32;
export const isLongTagline = (brand: Brand): boolean => [...brand.tagline].length > BRAND_TAGLINE_LONG;

/** Title of the page, and through it of the desktop window: «Concord — …». */
export const DOCUMENT_TITLE = `${APP_NAME} — ${TITLE_SUFFIX}`;

function readCache(): Brand {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = normalizeBrand(JSON.parse(raw));
      if (parsed) return parsed;
    }
  } catch {
    /* storage blocked or corrupt: use the default */
  }
  return { ...DEFAULT_BRAND };
}

/** Accepts the server's JSON; returns null when it is not a usable brand. */
export function normalizeBrand(value: unknown): Brand | null {
  if (!value || typeof value !== 'object') return null;
  const { tagline } = value as Record<string, unknown>;
  if (typeof tagline !== 'string') return null;
  return { tagline: tagline.trim() };
}

let current: Brand = readCache();
const listeners = new Set<() => void>();

if (typeof document !== 'undefined') document.title = DOCUMENT_TITLE;

export function getBrand(): Brand {
  return current;
}

/** Replaces the tagline everywhere (sidebar, login). */
export function setBrand(next: unknown): void {
  const brand = normalizeBrand(next);
  if (!brand || brand.tagline === current.tagline) return;
  current = brand;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(brand));
  } catch {
    /* ignore */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBrand(): Brand {
  return useSyncExternalStore(subscribe, getBrand, getBrand);
}

/** Fetches the public brand once (works signed out, e.g. on the login screen). */
export async function loadBrand(fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    const res = await fetchImpl('/api/brand', { credentials: 'include' });
    if (res.ok) setBrand(await res.json());
  } catch {
    /* offline or old server: keep the cached/default brand */
  }
}

/** Test helper. */
export function resetBrandForTests(): void {
  current = { ...DEFAULT_BRAND };
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
  for (const listener of listeners) listener();
}
