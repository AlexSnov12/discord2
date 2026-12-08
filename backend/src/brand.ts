import type { DB } from './db.js';

/**
 * Visible brand of the server. Internally the app is still «Discord 2» (repo, containers,
 * packages, binaries); users see «Yo y los <word>», and the admin can change the word and
 * the tagline at any time.
 */
export interface Brand {
  /** The X in «Yo y los X». */
  word: string;
  /** Tagline under the name (sidebar header, login). May be empty. */
  tagline: string;
}

export const DEFAULT_BRAND: Readonly<Brand> = Object.freeze({
  word: 'Panas',
  tagline: 'Esta vez es personal',
});

export const BRAND_WORD_MAX = 24;
export const BRAND_TAGLINE_MAX = 60;

const KEY_WORD = 'brand.word';
const KEY_TAGLINE = 'brand.tagline';

// Letters and digits of any script, plus a few joiners. Must start with a letter or digit.
const WORD_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} '’.&-]*$/u;
// Control characters, angle brackets and invisible format characters are never accepted.
const FORBIDDEN_RE = /[\p{Cc}\p{Cf}<>]/u;

export type BrandValidation = { ok: true; brand: Brand } | { ok: false; error: string };

const normalize = (value: string) => value.normalize('NFC').trim().replace(/\s+/gu, ' ');

/** Validates and normalizes (NFC, trimmed, single spaces) a brand update. */
export function validateBrand(input: { word?: unknown; tagline?: unknown }, current: Brand): BrandValidation {
  const word = input.word === undefined ? current.word : input.word;
  const tagline = input.tagline === undefined ? current.tagline : input.tagline;
  if (typeof word !== 'string' || typeof tagline !== 'string') {
    return { ok: false, error: 'La palabra y el subtítulo deben ser texto' };
  }
  // Line breaks and tabs inside the text are rejected (not folded into spaces).
  if (FORBIDDEN_RE.test(word.trim())) {
    return { ok: false, error: 'La palabra solo admite letras, números, espacios y . - \' &' };
  }
  if (FORBIDDEN_RE.test(tagline.trim())) {
    return { ok: false, error: 'El subtítulo no admite < >, saltos de línea ni caracteres de control' };
  }
  const w = normalize(word);
  const t = normalize(tagline);
  if (w.length === 0) return { ok: false, error: 'La palabra no puede estar vacía' };
  if ([...w].length > BRAND_WORD_MAX) {
    return { ok: false, error: `La palabra admite como mucho ${BRAND_WORD_MAX} caracteres` };
  }
  if (!WORD_RE.test(w)) {
    return { ok: false, error: 'La palabra solo admite letras, números, espacios y . - \' &' };
  }
  if ([...t].length > BRAND_TAGLINE_MAX) {
    return { ok: false, error: `El subtítulo admite como mucho ${BRAND_TAGLINE_MAX} caracteres` };
  }
  return { ok: true, brand: { word: w, tagline: t } };
}

/** Reads the stored brand, falling back to the defaults for anything not set. */
export function getBrand(db: DB): Brand {
  const rows = db
    .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
    .all(KEY_WORD, KEY_TAGLINE) as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    word: map.get(KEY_WORD) ?? DEFAULT_BRAND.word,
    tagline: map.get(KEY_TAGLINE) ?? DEFAULT_BRAND.tagline,
  };
}

/** Persists an already validated brand. */
export function saveBrand(db: DB, brand: Brand): void {
  const upsert = db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );
  const now = Date.now();
  db.transaction(() => {
    upsert.run(KEY_WORD, brand.word, now);
    upsert.run(KEY_TAGLINE, brand.tagline, now);
  })();
}
