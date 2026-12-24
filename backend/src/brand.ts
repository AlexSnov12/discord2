import type { DB } from './db.js';

/**
 * Visible brand of the server. The app is called «Concord» for everyone (fixed, see APP_NAME); internally the
 * project is still «Discord 2» (repo, containers, packages, binaries). The admin can only change the tagline.
 */
export const APP_NAME = 'Concord';

export interface Brand {
  /** Always APP_NAME; sent so clients never have to hard-code it. */
  name: string;
  /** Tagline under the name (sidebar header, login). May be empty. */
  tagline: string;
}

export const DEFAULT_TAGLINE = 'Esta vez es personal';
export const BRAND_TAGLINE_MAX = 60;

const KEY_TAGLINE = 'brand.tagline';

// Control characters, angle brackets and invisible format characters are never accepted.
const FORBIDDEN_RE = /[\p{Cc}\p{Cf}<>]/u;

export type BrandValidation = { ok: true; brand: Brand } | { ok: false; error: string };

const normalize = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ');

/** Validates and normalizes (NFC, trimmed, single spaces) a tagline update. Other fields are ignored. */
export function validateBrand(input: { tagline?: unknown }, current: Brand): BrandValidation {
  const tagline = input.tagline === undefined ? current.tagline : input.tagline;
  if (typeof tagline !== 'string') return { ok: false, error: 'El subtítulo debe ser texto' };
  // Line breaks and tabs inside the text are rejected (not folded into spaces).
  if (FORBIDDEN_RE.test(tagline.trim())) {
    return { ok: false, error: 'El subtítulo no admite < >, saltos de línea ni caracteres de control' };
  }
  const t = normalize(tagline);
  if ([...t].length > BRAND_TAGLINE_MAX) {
    return { ok: false, error: `El subtítulo admite como mucho ${BRAND_TAGLINE_MAX} caracteres` };
  }
  return { ok: true, brand: { name: APP_NAME, tagline: t } };
}

/** Reads the stored tagline, falling back to the default. */
export function getBrand(db: DB): Brand {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY_TAGLINE) as { value: string } | undefined;
  return { name: APP_NAME, tagline: row?.value ?? DEFAULT_TAGLINE };
}

/** Persists an already validated brand. */
export function saveBrand(db: DB, brand: Brand): void {
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(KEY_TAGLINE, brand.tagline, Date.now());
}
