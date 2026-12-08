import { useSyncExternalStore } from 'react';

/**
 * Visible brand of the server: «Yo y los <word>» plus a tagline, both editable by the admin.
 * Internally the project is still «Discord 2»; that name must not reach the UI.
 *
 * The server is the source of truth (`GET /api/brand`, live `brand:updated` over WS). The last
 * value seen is cached in localStorage only so the first paint does not flash the default.
 */
export interface Brand {
  word: string;
  tagline: string;
}

export const DEFAULT_BRAND: Readonly<Brand> = Object.freeze({ word: 'Panas', tagline: 'Esta vez es personal' });
/** Same limits as the backend (`backend/src/brand.ts`). */
export const BRAND_WORD_MAX = 24;
export const BRAND_TAGLINE_MAX = 60;
/** Fixed visible name used where the server's brand is not known yet (launcher, picker). */
export const BRAND_FALLBACK_NAME = 'Yo y los…';
const TITLE_SUFFIX = 'Voz, streaming y co-watching';
const CACHE_KEY = 'discord2.brand';

export const brandName = (brand: Brand): string => `Yo y los ${brand.word}`;
export type BrandSize = 's' | 'm' | 'l';

/**
 * Size step for the visible name, so long names shrink progressively before wrapping:
 * up to 16 characters («Yo y los Panas») normal, up to 24 a bit smaller, longer ones smallest.
 * The CSS classes are `brand-size-s|m|l` (styles.css).
 */
export function brandNameSize(brand: Brand): BrandSize {
  const length = [...brandName(brand)].length;
  if (length <= 16) return 's';
  if (length <= 24) return 'm';
  return 'l';
}

/** Taglines longer than this get the smaller type step (`brand-tagline-long`). */
export const BRAND_TAGLINE_LONG = 32;
export const isLongTagline = (brand: Brand): boolean => [...brand.tagline].length > BRAND_TAGLINE_LONG;

export const brandDocumentTitle = (brand: Brand): string => `${brandName(brand)} — ${TITLE_SUFFIX}`;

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
  const { word, tagline } = value as Record<string, unknown>;
  if (typeof word !== 'string' || !word.trim()) return null;
  return { word: word.trim(), tagline: typeof tagline === 'string' ? tagline.trim() : '' };
}

let current: Brand = readCache();
const listeners = new Set<() => void>();

function applyDocumentTitle(): void {
  if (typeof document !== 'undefined') document.title = brandDocumentTitle(current);
}
applyDocumentTitle();

export function getBrand(): Brand {
  return current;
}

/** Replaces the brand everywhere (sidebar, login, document title and, through it, Electron). */
export function setBrand(next: unknown): void {
  const brand = normalizeBrand(next);
  if (!brand) return;
  if (brand.word === current.word && brand.tagline === current.tagline) {
    applyDocumentTitle();
    return;
  }
  current = brand;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(brand));
  } catch {
    /* ignore */
  }
  applyDocumentTitle();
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
  applyDocumentTitle();
  for (const listener of listeners) listener();
}
