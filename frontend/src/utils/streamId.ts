/** Quita el sufijo `-viewer` de las sesiones LiveKit de solo suscripción. */
export function stripViewerSuffix(identity: string): string {
  return identity.endsWith('-viewer') ? identity.slice(0, -'-viewer'.length) : identity;
}

/**
 * Identificador estable de una transmisión (`<identidad>:<fuente>`, sin sufijo `-viewer`),
 * compartido entre cliente y servidor para asociar reacciones de stickers a una transmisión.
 */
export function streamIdFor(identity: string, source: string): string {
  return `${stripViewerSuffix(identity)}:${source}`;
}
