export const MAX_PASTED_TRACKS = 300;
const MAX_LINE = 200;

export interface PastedTrack {
  artist: string;
  title: string;
  durationSec: number | null;
}

export class PasteError extends Error {}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const parseDuration = (v: string | undefined): number | null => {
  if (!v) return null;
  const m = /^(\d+):([0-5]?\d)$/.exec(v.trim());
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  return /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
};

const ARTIST_HEADER = /^(artist|artista|autor)$/i;
const TITLE_HEADER = /^(title|t[ií]tulo|track|canci[oó]n|nombre)$/i;

/**
 * One track per line: `artista - título` (hyphen, en or em dash), or simple CSV
 * `artista,título[,m:ss]` (a header row `title,artist` swaps the order). A line
 * with neither separator is searched as free text. Throws PasteError past 300 lines.
 */
export function parseTrackLines(text: string): PastedTrack[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new PasteError('La lista está vacía.');
  let titleFirst = false;
  const first = splitCsv(lines[0]!);
  if (first.length >= 2 && ((ARTIST_HEADER.test(first[0]!) && TITLE_HEADER.test(first[1]!)) || (TITLE_HEADER.test(first[0]!) && ARTIST_HEADER.test(first[1]!)))) {
    titleFirst = TITLE_HEADER.test(first[0]!);
    lines.shift();
  }
  if (lines.length === 0) throw new PasteError('La lista está vacía.');
  if (lines.length > MAX_PASTED_TRACKS) {
    throw new PasteError(`Demasiadas líneas (${lines.length}); el máximo es ${MAX_PASTED_TRACKS}.`);
  }
  return lines.map((line) => {
    if (line.length > MAX_LINE) throw new PasteError(`Línea demasiado larga: «${line.slice(0, 30)}…»`);
    const dash = /^(.+?)\s+[-–—]\s+(.+)$/.exec(line);
    if (dash) return { artist: dash[1]!.trim(), title: dash[2]!.trim(), durationSec: null };
    if (line.includes(',')) {
      const cols = splitCsv(line);
      const [a, b] = titleFirst ? [cols[1], cols[0]] : [cols[0], cols[1]];
      if (a && b) return { artist: a, title: b, durationSec: parseDuration(cols[2]) };
    }
    return { artist: '', title: line, durationSec: null };
  });
}
