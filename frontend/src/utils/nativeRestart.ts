/**
 * Volver al motor nativo cuando se cae a mitad de llamada.
 *
 * El cascarón de escritorio reinicia el motor solo (`desktop/src/sidecar.js`: 1 s, 2 s… y lo que tarde en
 * arrancar), pero el reintento de la llamada empieza al segundo. Sin esperar, el motor aún no responde y la
 * llamada sigue en modo navegador: sin la pantalla que se compartía y con otro procesado del micrófono. Por
 * eso, si el motor se perdió hace poco, se le espera un rato antes de pasar al navegador.
 */

/** Cuánto se espera al motor reiniciado antes de seguir por el navegador. */
export const NATIVE_RESTART_WAIT_MS = 20_000;
/** Cada cuánto se prueba a conectar mientras tanto. */
export const NATIVE_RESTART_POLL_MS = 1_000;
/** Una caída más antigua que esto ya no se espera (p. ej. el motor se rindió hace rato). */
export const NATIVE_LOST_RECENT_MS = 120_000;

export const NATIVE_ENGINE_LOST_MESSAGE =
  'El motor de voz se detuvo y no volvió a arrancar: la llamada sigue por el navegador integrado. ' +
  'Si se oye peor, reinicia la app.';

/** Si una caída del motor en `lostAt` (0 = ninguna) es lo bastante reciente para esperarle. */
export function engineLostRecently(lostAt: number, now: number): boolean {
  return lostAt > 0 && now - lostAt >= 0 && now - lostAt <= NATIVE_LOST_RECENT_MS;
}

export interface WaitForEngineOptions {
  timeoutMs?: number;
  pollMs?: number;
  isCancelled?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Prueba `connect` hasta que el motor responda, se cancele o pase `timeoutMs`.
 * @returns `ok` si respondió y los milisegundos esperados.
 */
export async function waitForNativeEngine(
  connect: () => Promise<boolean>,
  {
    timeoutMs = NATIVE_RESTART_WAIT_MS,
    pollMs = NATIVE_RESTART_POLL_MS,
    isCancelled = () => false,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: WaitForEngineOptions = {},
): Promise<{ ok: boolean; ms: number }> {
  const start = now();
  for (;;) {
    if (isCancelled()) return { ok: false, ms: now() - start };
    const ok = await connect().catch(() => false);
    if (ok) return { ok: true, ms: now() - start };
    if (now() - start + pollMs > timeoutMs) return { ok: false, ms: now() - start };
    await sleep(pollMs);
  }
}
