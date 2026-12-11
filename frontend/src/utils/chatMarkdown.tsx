import { useState, type ReactNode } from 'react';

/**
 * Small, safe subset of Discord's markdown for chat messages, rendered as React nodes (never
 * innerHTML): ```code blocks```, `code`, **bold**, __underline__, *italic* / _italic_,
 * ~~strike~~, ||spoiler||, "> " quotes, clickable http(s) links and @mentions.
 */

export interface ChatTextOptions {
  /** Lower-cased usernames that can be mentioned. */
  mentionable?: ReadonlySet<string>;
  /** Lower-cased name of the signed-in user (their mentions get highlighted). */
  me?: string | null;
}

const URL_RE = /^https?:\/\/[^\s<]+[^\s<.,:;"')\]!?]/;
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

    if (ch === '@' && atBoundary(text, i) && opts.mentionable) {
      const m = MENTION_RE.exec(rest);
      // Names may end in "." or "-": try the longest known prefix ("@ana." → "ana").
      let name = m?.[1] ?? '';
      while (name && !opts.mentionable.has(name.toLowerCase())) name = name.slice(0, -1);
      if (name) {
        flush();
        const mine = !!opts.me && name.toLowerCase() === opts.me;
        out.push(
          <span key={key()} className={`md-mention${mine ? ' me' : ''}`}>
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

/** Whether `text` mentions `name` (case-insensitive, as a whole word, outside code). */
export function mentionsUser(text: string, name: string | null | undefined): boolean {
  if (!name || !text.includes('@')) return false;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(withoutCode);
}
