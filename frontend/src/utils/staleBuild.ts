/**
 * Tras un despliegue, una pestaña (o la WebView de Android) abierta con la versión anterior pide
 * trozos JS que el servidor ya no tiene: `import()` falla y Vite emite `vite:preloadError`. La
 * salida es recargar para tomar la versión nueva, pero:
 * - solo una vez: si tras recargar vuelve a fallar en poco tiempo (servidor caído, sin red), no se
 *   recarga en bucle; el panel enseña su «No se pudo cargar · Reintentar»;
 * - nunca en mitad de una llamada: la recarga se aplaza hasta que se salga de la sala de voz.
 */

export const STALE_RELOAD_KEY = 'd2:recarga-version-nueva';
/** Si la última recarga por versión nueva fue hace menos de esto, no se repite. */
export const STALE_RELOAD_GUARD_MS = 5 * 60_000;

interface StaleBuildDeps {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  reload: () => void;
  now: () => number;
}

let deps: StaleBuildDeps | null = null;
let blocked = false;
let pending = false;

function recentlyReloaded(d: StaleBuildDeps): boolean {
  const last = Number(d.storage?.getItem(STALE_RELOAD_KEY) ?? NaN);
  return Number.isFinite(last) && d.now() - last >= 0 && d.now() - last < STALE_RELOAD_GUARD_MS;
}

function reloadNow(d: StaleBuildDeps): void {
  pending = false;
  try {
    d.storage?.setItem(STALE_RELOAD_KEY, String(d.now()));
  } catch {
    // Sin almacenamiento no hay protección contra bucles: mejor no recargar.
    return;
  }
  d.reload();
}

/** Lo que hace la app ante un `vite:preloadError` (exportado para los tests). */
export function handleStaleBuild(): void {
  const d = deps;
  if (!d || !d.storage || recentlyReloaded(d)) return;
  if (blocked) {
    pending = true;
    return;
  }
  reloadNow(d);
}

/**
 * Bloquea o desbloquea la recarga (App la bloquea mientras hay una llamada). Al desbloquear, si había
 * una recarga aplazada, se hace entonces.
 */
export function setStaleReloadBlocked(next: boolean): void {
  blocked = next;
  const d = deps;
  if (!next && pending && d) {
    if (recentlyReloaded(d)) pending = false;
    else reloadNow(d);
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Instala el manejador global. Devuelve la función para quitarlo (tests). */
export function installStaleBuildReload(overrides: Partial<StaleBuildDeps> = {}): () => void {
  deps = {
    storage: overrides.storage !== undefined ? overrides.storage : safeSessionStorage(),
    reload: overrides.reload ?? (() => window.location.reload()),
    now: overrides.now ?? Date.now,
  };
  blocked = false;
  pending = false;
  // Sin preventDefault: el import sigue fallando y el panel muestra su error mientras se recarga.
  const onPreloadError = () => handleStaleBuild();
  window.addEventListener('vite:preloadError', onPreloadError);
  return () => {
    window.removeEventListener('vite:preloadError', onPreloadError);
    deps = null;
  };
}
