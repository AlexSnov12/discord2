/**
 * Logotipo «casete» de la app (misma pieza que el icono maestro `desktop/icons/icon.svg`),
 * dibujado con tokens Mixtape: cuerpo ácido, sombra dura magenta, ventana y bobinas.
 * Es decorativo: el nombre visible va siempre en texto al lado.
 */
export function BrandMark({ size = 34, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      className={`brand-mark ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 512 512"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M0 0H460L512 52V512H0Z" fill="var(--mx-asfalto)" />
      <rect x="58" y="136" width="400" height="260" rx="22" fill="var(--mx-directo)" />
      <rect x="40" y="118" width="400" height="260" rx="22" fill="var(--mx-acido)" stroke="var(--mx-tinta)" strokeWidth="14" />
      <rect x="96" y="168" width="288" height="108" rx="54" fill="var(--mx-tinta)" />
      <circle cx="156" cy="222" r="38" fill="var(--mx-tiza)" />
      <circle cx="324" cy="222" r="38" fill="var(--mx-tiza)" />
      <circle cx="156" cy="222" r="15" fill="var(--mx-tinta)" />
      <circle cx="324" cy="222" r="15" fill="var(--mx-tinta)" />
      <path d="M132 378L160 316H320L348 378Z" fill="var(--mx-tinta)" />
    </svg>
  );
}
