/**
 * Notice for a browser/Android microphone that could not be started (`getUserMedia`).
 * The call stays connected listen-only in every case; only the hint changes.
 */
export function micStartFailureMessage(err: unknown): string {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') {
    return 'No hay micrófono: estás solo escuchando. Conecta uno y pulsa el botón del micro para activarlo.';
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Sin permiso de micrófono: estás solo escuchando. Dale permiso y pulsa el botón del micro.';
  }
  if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') {
    return 'No se pudo abrir el micrófono (¿lo usa otra app?): estás solo escuchando. Pulsa el botón del micro para reintentar.';
  }
  return 'No se pudo activar el micrófono; estás conectado en modo escucha.';
}
