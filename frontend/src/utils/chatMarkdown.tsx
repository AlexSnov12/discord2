import { useState, type ReactNode } from 'react';

/**
 * Small, safe subset of Discord's markdown for chat messages, rendered as React nodes (never
 * innerHTML): ```code blocks```, `code`, **bold**, __underline__, *italic* / _italic_,
 * ~~strike~~, ||spoiler||, "> " quotes, clickable http(s) links (also bare domains such as
 * `ejemplo.com/ruta`, opened as https) and @mentions.
 */

export interface ChatTextOptions {
  /** Lower-cased usernames that can be mentioned. */
  mentionable?: ReadonlySet<string>;
  /** Lower-cased name of the signed-in user (their mentions get highlighted). */
  me?: string | null;
  /** Lower-cased words that mention everyone («all», «todos»…): highlighted like one's own. */
  everyone?: ReadonlySet<string>;
}

const URL_RE = /^https?:\/\/[^\s<]+[^\s<.,:;"')\]!?]/;
/**
 * Bare domain without scheme: `ejemplo.com`, `sub.dominio.es/ruta`, `www.x.org:8080/a?b`.
 * Group 1 is the host, group 2 its TLD (checked against `BARE_TLDS`). The lookahead keeps it
 * from ending in the middle of a word, an e-mail (`ana.es@x.com`) or a file name (`a.com.txt`).
 */
const BARE_DOMAIN_RE =
  /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?::\d{2,5})?(?:[/?#][^\s<]*[^\s<.,:;"')\]!?]|\/)?(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}])/iu;

/**
 * TLDs linked without `www.`. A short list on purpose: no TLD that is also a common file
 * extension (`.py`, `.rs`, `.md`, `.sh`, `.pl`, `.zip`, `.mov`…) so `main.py` stays text.
 */
const BARE_TLDS = new Set(
  (
    'com net org edu gov int info biz io dev app ai co me tv gg fm ly xyz site online store shop tech ' +
    'blog page cloud club live news wiki social games music art design studio email link zone space ' +
    'world today es eu uk de fr it pt nl be ch at se dk fi ie ru ua cn jp kr in br mx ar cl pe uy ve ec ' +
    'bo cr gt us ca au nz cat gal eus'
  ).split(' '),
);

/** Characters that, right before a bare domain, mean it is part of something else (mail, path…). */
const NOT_BEFORE_BARE = /[@.\-/\\:#]/;

/** Matches a bare domain at the start of `text`; null when it is not one worth linking. */
export function matchBareDomain(text: string): string | null {
  const m = BARE_DOMAIN_RE.exec(text);
  if (!m) return null;
  const host = m[1]!.toLowerCase();
  if (!host.startsWith('www.') && !BARE_TLDS.has(m[2]!.toLowerCase())) return null;
  return m[0];
}

const MENTION_RE = /^@([\p{L}\p{N}_.-]{1,32})/u;

/** Inline delimiters, longest first so `**` wins over `*`. */
const INLINE: Array<{ open: string; close: string; tag: 'strong' | 'u' | 'em' | 's' | 'spoiler' }> = [
  { open: '**', close: '**', tag: 'strong' },
  { open: '__', close: '__', tag: 'u' },
  { open: '~~', close: '~~', tag: 's' },
  { open: '||', close: '||', tag: 'spoiler' },
  { open: '*', close: '*', tag: 'em' },
  { open: '_', close: '_', tag: 'em' },
];

function Spoiler({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState(false);
  return (
    <span
      className={`md-spoiler${shown ? ' shown' : ''}`}
      role={shown ? undefined : 'button'}
      tabIndex={shown ? undefined : 0}
      aria-label={shown ? undefined : 'Spoiler: pulsa para mostrar'}
      onClick={() => setShown(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          setShown(true);
        }
      }}
    >
      {children}
    </span>
  );
}

/** True when `text[i]` can start a word-delimited token (start or after a non-word char). */
const atBoundary = (text: string, i: number) => i === 0 || !/[\p{L}\p{N}_]/u.test(text[i - 1]!);

function renderInline(text: string, opts: ChatTextOptions, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = '';
  let k = 0;
  const flush = () => {
    if (plain) out.push(plain);
    plain = '';
  };
  const key = () => `${keyPrefix}-${k++}`;

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const rest = text.slice(i);

    if (ch === '\\' && i + 1 < text.length && /[*_~|`\\@]/.test(text[i + 1]!)) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        out.push(<code key={key()} className="md-code">{text.slice(i + 1, end)}</code>);
        i = end + 1;
        continue;
      }
    }

    if ((ch === 'h' || ch === 'H') && atBoundary(text, i)) {
      const m = URL_RE.exec(rest);
      if (m) {
        flush();
        out.push(
          <a key={key()} href={m[0]} target="_blank" rel="noopener noreferrer" className="md-link">
            {m[0]}
          </a>,
        );
        i += m[0].length;
        continue;
      }
    }

    if (/[a-z0-9]/i.test(ch) && atBoundary(text, i) && !(i > 0 && NOT_BEFORE_BARE.test(text[i - 1]!))) {
      const bare = matchBareDomain(rest);
      if (bare) {
        flush();
        out.push(
          <a key={key()} href={`https://${bare}`} target="_blank" rel="noopener noreferrer" className="md-link">
            {bare}
          </a>,
        );
        i += bare.length;
        continue;
      }
    }

    if (ch === '@' && atBoundary(text, i) && (opts.mentionable || opts.everyone)) {
      const m = MENTION_RE.exec(rest);
      const known = (n: string) => !!opts.mentionable?.has(n) || !!opts.everyone?.has(n);
      // Names may end in "." or "-": try the longest known prefix ("@ana." → "ana").
      let name = m?.[1] ?? '';
      while (name && !known(name.toLowerCase())) name = name.slice(0, -1);
      // Only a trailing "." or "-" may be left out: "@allison" is not "@all".
      if (name && /[\p{L}\p{N}_]/u.test(m![1].charAt(name.length))) name = '';
      if (name) {
        flush();
        // A word for everyone wins over a person with the same name (the server forbids that pair).
        const all = !!opts.everyone?.has(name.toLowerCase());
        const mine = all || (!!opts.me && name.toLowerCase() === opts.me);
        out.push(
          <span key={key()} className={`md-mention${mine ? ' me' : ''}${all ? ' everyone' : ''}`}>
            @{name}
          </span>,
        );
        i += name.length + 1;
        continue;
      }
    }

    let matched = false;
    for (const d of INLINE) {
      if (!rest.startsWith(d.open)) continue;
      // `_` only works on word boundaries (snake_case stays as is).
      if (d.open === '_' && !atBoundary(text, i)) continue;
      const start = i + d.open.length;
      if (start >= text.length || /\s/.test(text[start]!)) continue;
      let end = text.indexOf(d.close, start);
      // `*a **b** c*`: skip a `**` when looking for a single `*`.
      while (end !== -1 && d.close.length === 1 && text[end + 1] === d.close) end = text.indexOf(d.close, end + 2);
      if (end <= start || /\s/.test(text[end - 1]!)) continue;
      if (d.open === '_' && end + 1 < text.length && /[\p{L}\p{N}]/u.test(text[end + 1]!)) continue;
      flush();
      const inner = renderInline(text.slice(start, end), opts, key());
      const k2 = key();
      if (d.tag === 'spoiler') out.push(<Spoiler key={k2}>{inner}</Spoiler>);
      else if (d.tag === 'strong') out.push(<strong key={k2}>{inner}</strong>);
      else if (d.tag === 'u') out.push(<u key={k2}>{inner}</u>);
      else if (d.tag === 's') out.push(<s key={k2}>{inner}</s>);
      else out.push(<em key={k2}>{inner}</em>);
      i = end + d.close.length;
      matched = true;
      break;
    }
    if (matched) continue;

    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

/** Renders lines: consecutive "> " lines become one quote, the rest keep their line breaks. */
function renderLines(text: string, opts: ChatTextOptions, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const lines = text.split('\n');
  let quote: string[] = [];
  let normal: string[] = [];
  let k = 0;
  const flushNormal = () => {
    if (normal.length === 0) return;
    const nodes: ReactNode[] = [];
    normal.forEach((line, idx) => {
      if (idx > 0) nodes.push('\n');
      nodes.push(...renderInline(line, opts, `${keyPrefix}-n${k}-${idx}`));
    });
    out.push(<span key={`${keyPrefix}-n${k++}`}>{nodes}</span>);
    normal = [];
  };
  const flushQuote = () => {
    if (quote.length === 0) return;
    const nodes: ReactNode[] = [];
    quote.forEach((line, idx) => {
      if (idx > 0) nodes.push('\n');
      nodes.push(...renderInline(line, opts, `${keyPrefix}-q${k}-${idx}`));
    });
    out.push(<blockquote key={`${keyPrefix}-q${k++}`} className="md-quote">{nodes}</blockquote>);
    quote = [];
  };
  for (const line of lines) {
    const q = /^>\s?(.*)$/.exec(line);
    if (q) {
      flushNormal();
      quote.push(q[1]!);
    } else {
      flushQuote();
      normal.push(line);
    }
  }
  flushNormal();
  flushQuote();
  return out;
}

export function renderChatText(text: string, opts: ChatTextOptions = {}): ReactNode[] {
  const out: ReactNode[] = [];
  const fence = /```(?:([\w+-]{1,20})\n)?([\s\S]*?)```/g;
  let last = 0;
  let k = 0;
  for (let m = fence.exec(text); m; m = fence.exec(text)) {
    if (m.index > last) out.push(...renderLines(text.slice(last, m.index).replace(/\n$/, ''), opts, `b${k}`));
    const code = m[2]!.replace(/^\n/, '').replace(/\n$/, '');
    out.push(
      <pre key={`pre${k}`} className="md-pre" data-lang={m[1] || undefined}>
        <code>{code}</code>
      </pre>,
    );
    k += 1;
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...renderLines(text.slice(last).replace(/^\n/, ''), opts, `b${k}`));
  return out;
}

/**
 * Whether `text` mentions everyone with one of `words` (whole word, any case, outside code).
 * Same rule as the server (`backend/src/mentions.ts`).
 */
export function mentionsEveryone(text: string, words: readonly string[]): boolean {
  if (!text.includes('@') || words.length === 0) return false;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const alternatives = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@(?:${alternatives})(?![\\p{L}\\p{N}_])`, 'iu').test(withoutCode);
}

/** Whether `text` mentions `name` (case-insensitive, as a whole word, outside code). */
export function mentionsUser(text: string, name: string | null | undefined): boolean {
  if (!name || !text.includes('@')) return false;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(withoutCode);
}
