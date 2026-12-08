import { avatarColorIndex } from '../Avatar.js';

/** Iniciales de hasta dos palabras, para la etiqueta de la cinta. */
export function cassetteInitials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return (
    words
      .slice(0, 2)
      .map((w) => Array.from(w)[0])
      .join('')
      .toUpperCase() || '?'
  );
}

interface CassetteArtProps {
  /** Nombre de la lista: da las iniciales y el color de la etiqueta. */
  name: string;
  /** Texto corto en la etiqueta (origen de la lista). */
  caption: string;
}

/** Cinta de casete decorativa (SVG plano con tokens) para las tarjetas de playlists guardadas. */
export function CassetteArt({ name, caption }: CassetteArtProps) {
  // Mismo reparto estable que los avatares, con sus propios tokens de etiqueta.
  const label = `var(--mx-etiqueta-${avatarColorIndex(name)})`;
  return (
    <svg className="cassette-art" viewBox="0 0 200 126" aria-hidden="true" focusable="false">
      <rect x="2" y="2" width="196" height="122" fill="var(--mx-cinta-alta)" stroke="var(--mx-tinta)" strokeWidth="4" />
      <rect x="14" y="12" width="172" height="80" fill={label} />
      <text x="22" y="40" fontFamily="var(--mx-font-display)" fontSize="24" letterSpacing="1" fill="var(--mx-tinta)">
        {cassetteInitials(name)}
      </text>
      <text x="178" y="30" textAnchor="end" fontFamily="var(--mx-font-mono)" fontSize="12" fill="var(--mx-tinta)">
        {caption}
      </text>
      <rect x="38" y="50" width="124" height="34" fill="var(--mx-tinta)" />
      <path d="M62 67h76" stroke="var(--mx-cinta-alta)" strokeWidth="12" />
      {[62, 138].map((cx) => (
        <g key={cx}>
          <circle cx={cx} cy="67" r="12" fill="var(--mx-asfalto)" stroke="var(--mx-tiza)" strokeWidth="3" />
          <path d={`M${cx} 57v20M${cx - 10} 67h20`} stroke="var(--mx-tiza)" strokeWidth="3" />
        </g>
      ))}
      <path d="M42 122l10-22h96l10 22" fill="var(--mx-cinta)" stroke="var(--mx-tinta)" strokeWidth="3" />
      {[70, 100, 130].map((cx) => (
        <circle key={cx} cx={cx} cy="112" r="4" fill="var(--mx-tinta)" />
      ))}
      {[9, 191].map((cx) => (
        <circle key={cx} cx={cx} cy="115" r="3" fill="var(--mx-polvo)" />
      ))}
    </svg>
  );
}
