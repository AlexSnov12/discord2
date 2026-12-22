import type { DB } from './db.js';

/**
 * Words that mention everyone in the chat («@all», «@todos»…), editable by the admin. They all
 * behave the same: they notify every reader and are highlighted. Each message keeps the word its
 * author typed; only the list of accepted words lives here.
 */
export const DEFAULT_EVERYONE_WORDS: readonly string[] = Object.freeze(['all']);
export const EVERYONE_WORDS_MAX = 10;
export const EVERYONE_WORD_MAX_LENGTH = 32;

const KEY = 'mentions.everyone';
/** The characters a chat mention can have (same as the client: `@[\p{L}\p{N}_.-]{1,32}`). */
const WORD_RE = /^[\p{L}\p{N}_.-]+$/u;

export type EveryoneWordsValidation = { ok: true; words: string[] } | { ok: false; error: string };

/**
 * Validates and normalizes a new list: leading «@» dropped, lower case (they match in any case),
 * duplicates removed, no spaces, at most EVERYONE_WORDS_MAX words of EVERYONE_WORD_MAX_LENGTH.
 * A word may not be somebody's name (user name or visible name): «@ana» must keep meaning Ana.
 */
export function validateEveryoneWords(input: unknown, takenNames: Iterable<string>): EveryoneWordsValidation {
  if (!Array.isArray(input)) return { ok: false, error: 'La lista de palabras no es válida' };
  const words: string[] = [];
  for (const raw of input) {
    if (typeof raw !== 'string') return { ok: false, error: 'Cada palabra debe ser texto' };
    const word = raw.normalize('NFC').trim().replace(/^@+/, '').toLowerCase();
    if (!word) continue;
    if (/\s/u.test(word)) return { ok: false, error: `«${raw.trim()}» lleva espacios: usa una sola palabra` };
    if (!WORD_RE.test(word)) {
      return { ok: false, error: `«${raw.trim()}» solo puede llevar letras, números y _ . -` };
    }
    if ([...word].length > EVERYONE_WORD_MAX_LENGTH) {
      return { ok: false, error: `«${raw.trim()}» es demasiado larga (máximo ${EVERYONE_WORD_MAX_LENGTH})` };
    }
    if (!words.includes(word)) words.push(word);
  }
  if (words.length === 0) return { ok: false, error: 'Deja al menos una palabra' };
  if (words.length > EVERYONE_WORDS_MAX) {
    return { ok: false, error: `Como mucho ${EVERYONE_WORDS_MAX} palabras` };
  }
  const taken = new Set([...takenNames].map((n) => n.trim().toLowerCase()));
  const clash = words.find((w) => taken.has(w));
  if (clash) return { ok: false, error: `«@${clash}» ya es el nombre de alguien: elige otra palabra` };
  return { ok: true, words };
}

/** The accepted words (the default «all» while the admin has not changed them). */
export function getEveryoneWords(db: DB): string[] {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY) as { value: string } | undefined;
  if (!row) return [...DEFAULT_EVERYONE_WORDS];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((w) => typeof w === 'string')) return parsed as string[];
  } catch {
    /* corrupt value: back to the default */
  }
  return [...DEFAULT_EVERYONE_WORDS];
}

export function saveEveryoneWords(db: DB, words: readonly string[]): void {
  db.prepare(
    'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(KEY, JSON.stringify(words), Date.now());
}

/** User names and visible names, which a word for everyone may not take. */
export function takenMentionNames(db: DB): string[] {
  const rows = db.prepare('SELECT username, display_name AS displayName FROM users').all() as Array<{
    username: string;
    displayName: string | null;
  }>;
  return rows.flatMap((r) => [r.username, ...(r.displayName?.trim() ? [r.displayName] : [])]);
}

/** Whether `text` mentions everyone with one of `words` (whole word, any case, outside code). */
export function mentionsEveryone(text: string, words: readonly string[]): boolean {
  if (!text.includes('@') || words.length === 0) return false;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const alternatives = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@(?:${alternatives})(?![\\p{L}\\p{N}_])`, 'iu').test(withoutCode);
}
