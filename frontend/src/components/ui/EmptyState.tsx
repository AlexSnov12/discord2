import type { ReactNode } from 'react';

/**
 * Illustrated empty / loading states of the Mixtape design system (see docs/DISENO.md).
 * Each art is a flat SVG drawn with the design tokens, so it follows the palette and stops
 * animating under `prefers-reduced-motion` (handled in styles/mixtape.css).
 */
export type EmptyStateArt = 'tape' | 'vinyl' | 'blank-tape' | 'browser' | 'signal';

interface EmptyStateProps {
  art: EmptyStateArt;
  title: string;
  description?: ReactNode;
  /** Buttons or links (primary action first). */
  actions?: ReactNode;
  /** Show the indeterminate progress bar (loading states). */
  busy?: boolean;
  /** Smaller variant for strips and side panels. */
  compact?: boolean;
  className?: string;
}

export function EmptyState({
  art,
  title,
  description,
  actions,
  busy = false,
  compact = false,
  className = '',
}: EmptyStateProps) {
  return (
    <div
      className={`empty-state-mx${compact ? ' is-compact' : ''} ${className}`.trim()}
      role={busy ? 'status' : undefined}
      aria-live={busy ? 'polite' : undefined}
    >
      <div className="empty-state-art" aria-hidden="true">
        {ART[art]}
      </div>
      <h3 className="empty-state-title">{title}</h3>
      {description && <p className="empty-state-text">{description}</p>}
      {busy && (
        <span className="empty-state-progress" aria-hidden="true">
          <i />
        </span>
      )}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  );
}

function Reel({ cx }: { cx: number }) {
  return (
    <g className="mx-reel" style={{ transformOrigin: `${cx}px 62px` }}>
      <circle cx={cx} cy="62" r="17" fill="var(--mx-asfalto)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <path
        d={`M${cx} 47v30M${cx - 15} 62h30M${cx - 10.6} 51.4l21.2 21.2M${cx + 10.6} 51.4l-21.2 21.2`}
        stroke="var(--mx-tiza)"
        strokeWidth="3"
      />
      <circle cx={cx} cy="62" r="5" fill="var(--mx-acido)" />
    </g>
  );
}

function Cassette({ label, spinning }: { label: string; spinning: boolean }) {
  return (
    <svg viewBox="0 0 200 130" className={spinning ? 'is-spinning' : undefined}>
      <rect x="10" y="12" width="180" height="108" fill="var(--mx-tinta)" />
      <rect x="4" y="6" width="180" height="108" fill="var(--mx-cinta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <rect x="16" y="16" width="156" height="22" fill={spinning ? 'var(--mx-acido)' : 'var(--mx-cinta-alta)'} />
      <text
        x="24"
        y="32"
        fontFamily="Anton, Impact, sans-serif"
        fontSize="13"
        letterSpacing="0.5"
        fill={spinning ? 'var(--mx-sobre-acido)' : 'var(--mx-polvo)'}
      >
        {label}
      </text>
      <rect x="38" y="44" width="112" height="36" fill="var(--mx-tinta)" />
      <path d="M60 62h68" stroke="#4a3a2a" strokeWidth="10" />
      <Reel cx={60} />
      <Reel cx={128} />
      <path d="M44 114l10-18h80l10 18" fill="var(--mx-cinta-alta)" stroke="var(--mx-tiza)" strokeWidth="3" />
    </svg>
  );
}

const ART: Record<EmptyStateArt, ReactNode> = {
  tape: <Cassette label="MIX · LADO A · REBOBINANDO" spinning />,
  'blank-tape': <Cassette label="CINTA EN BLANCO" spinning={false} />,
  vinyl: (
    <svg viewBox="0 0 200 130">
      <rect x="12" y="12" width="182" height="112" fill="var(--mx-tinta)" />
      <rect x="6" y="6" width="182" height="112" fill="var(--mx-cinta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <g className="mx-vinyl" style={{ transformOrigin: '80px 62px' }}>
        <circle cx="80" cy="62" r="46" fill="#050505" />
        <circle cx="80" cy="62" r="38" fill="none" stroke="#262626" strokeWidth="2" />
        <circle cx="80" cy="62" r="30" fill="none" stroke="#262626" strokeWidth="2" />
        <circle cx="80" cy="62" r="22" fill="none" stroke="#262626" strokeWidth="2" />
        <circle cx="80" cy="62" r="13" fill="var(--mx-directo)" />
        <rect x="76" y="53" width="8" height="4" fill="var(--mx-sobre-directo)" opacity="0.6" />
        <circle cx="80" cy="62" r="2.5" fill="#000" />
      </g>
      <circle cx="158" cy="26" r="8" fill="var(--mx-cinta-alta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <path d="M158 26 L162 90 L150 100" fill="none" stroke="var(--mx-tiza)" strokeWidth="4" />
      <rect x="143" y="97" width="12" height="8" fill="var(--mx-acido)" transform="rotate(30 149 101)" />
      <rect x="140" y="104" width="36" height="6" fill="var(--mx-cinta-alta)" />
    </svg>
  ),
  browser: (
    <svg viewBox="0 0 200 130">
      <rect x="12" y="12" width="182" height="112" fill="var(--mx-tinta)" />
      <rect x="6" y="6" width="182" height="112" fill="var(--mx-cinta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <rect x="6" y="6" width="182" height="20" fill="var(--mx-cinta-alta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <circle cx="18" cy="16" r="3" fill="var(--mx-directo)" />
      <circle cx="28" cy="16" r="3" fill="var(--mx-acido)" />
      <circle cx="38" cy="16" r="3" fill="var(--mx-neon)" />
      <rect x="50" y="12" width="120" height="8" fill="var(--mx-asfalto)" />
      <rect className="mx-skeleton" x="22" y="40" width="70" height="10" fill="var(--mx-cinta-alta)" />
      <rect className="mx-skeleton" x="22" y="58" width="150" height="8" fill="var(--mx-cinta-alta)" />
      <rect className="mx-skeleton" x="22" y="72" width="130" height="8" fill="var(--mx-cinta-alta)" />
      <rect className="mx-skeleton" x="22" y="86" width="140" height="8" fill="var(--mx-cinta-alta)" />
      <path d="M150 88l10 26 4-10 10-4z" fill="var(--mx-acido)" stroke="var(--mx-tinta)" strokeWidth="2" />
    </svg>
  ),
  signal: (
    <svg viewBox="0 0 200 130">
      <rect x="12" y="12" width="182" height="112" fill="var(--mx-tinta)" />
      <rect x="6" y="6" width="182" height="112" fill="var(--mx-cinta)" stroke="var(--mx-tiza)" strokeWidth="3" />
      <path
        className="mx-signal"
        d="M18 62 H70 L78 40 L88 86 L98 30 L108 92 L116 52 L122 62 H176"
        fill="none"
        stroke="var(--mx-acido)"
        strokeWidth="3"
      />
    </svg>
  ),
};
