/**
 * Estimación del desfase entre el reloj del servidor y el local, a partir del `serverNowMs` que
 * traen algunos mensajes del WebSocket.
 *
 * Cada muestra (`serverNowMs - Date.now()` al recibir) es el desfase real MENOS lo que tardó el
 * mensaje en llegar, así que la red solo puede hacerla más pequeña. La mejor estimación es la
 * mayor de las recientes (la que menos esperó), no la última: así un mensaje retrasado no mueve
 * la sincronía del cine ni de la playlist.
 */

/** Cuánto tiempo cuenta una muestra. */
export const CLOCK_SAMPLE_WINDOW_MS = 120_000;
/** Cambios menores que esto no se publican (no merece la pena repintar por ellos). */
export const CLOCK_OFFSET_TOLERANCE_MS = 50;
/** Tantas muestras seguidas muy por debajo de la estimación indican que el reloj local saltó. */
const JUMP_MS = 1000;
const JUMP_SAMPLES = 3;

export class ClockOffsetEstimator {
  private samples: Array<{ offset: number; at: number }> = [];
  private below = 0;

  /** Añade una muestra y devuelve la estimación actual. */
  add(offsetMs: number, nowMs: number = Date.now()): number {
    const current = this.estimate();
    if (current !== null && offsetMs < current - JUMP_MS) {
      // Un retraso puntual no basta; varios seguidos son un cambio del reloj local.
      this.below += 1;
      if (this.below >= JUMP_SAMPLES) {
        this.samples = [];
        this.below = 0;
      }
    } else {
      this.below = 0;
    }
    this.samples = this.samples.filter((s) => nowMs - s.at <= CLOCK_SAMPLE_WINDOW_MS);
    this.samples.push({ offset: offsetMs, at: nowMs });
    return this.estimate()!;
  }

  estimate(): number | null {
    if (this.samples.length === 0) return null;
    return Math.max(...this.samples.map((s) => s.offset));
  }
}

/** El valor que conviene publicar: el anterior si la nueva estimación apenas se mueve. */
export function nextPublishedOffset(published: number, estimate: number): number {
  return Math.abs(estimate - published) > CLOCK_OFFSET_TOLERANCE_MS ? estimate : published;
}
