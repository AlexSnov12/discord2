import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  STALE_RELOAD_GUARD_MS,
  STALE_RELOAD_KEY,
  installStaleBuildReload,
  setStaleReloadBlocked,
} from '../src/utils/staleBuild.js';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const fire = () => window.dispatchEvent(new Event('vite:preloadError'));

describe('recarga tras un despliegue (vite:preloadError)', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    uninstall = null;
  });

  it('recarga una vez y apunta cuándo', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    uninstall = installStaleBuildReload({ storage, reload, now: () => 1_000_000 });
    fire();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(STALE_RELOAD_KEY)).toBe('1000000');
  });

  it('no entra en bucle: si ya recargó hace poco, no vuelve a recargar', () => {
    const storage = memoryStorage();
    storage.setItem(STALE_RELOAD_KEY, '1000000');
    const reload = vi.fn();
    let t = 1_000_000 + 10_000;
    uninstall = installStaleBuildReload({ storage, reload, now: () => t });
    fire();
    fire();
    expect(reload).not.toHaveBeenCalled();

    // Pasado el margen, otra versión nueva sí recarga.
    t = 1_000_000 + STALE_RELOAD_GUARD_MS + 1;
    fire();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('en una llamada aplaza la recarga hasta colgar', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    uninstall = installStaleBuildReload({ storage, reload, now: () => 5 });
    setStaleReloadBlocked(true);
    fire();
    expect(reload).not.toHaveBeenCalled();
    setStaleReloadBlocked(true);
    expect(reload).not.toHaveBeenCalled();
    setStaleReloadBlocked(false);
    expect(reload).toHaveBeenCalledTimes(1);
    // Colgar otra vez sin nuevo fallo no recarga.
    setStaleReloadBlocked(true);
    setStaleReloadBlocked(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('sin almacenamiento no recarga (no habría protección contra bucles)', () => {
    const reload = vi.fn();
    uninstall = installStaleBuildReload({ storage: null, reload });
    fire();
    expect(reload).not.toHaveBeenCalled();
  });

  it('al desinstalar deja de escuchar', () => {
    const reload = vi.fn();
    uninstall = installStaleBuildReload({ storage: memoryStorage(), reload });
    uninstall();
    uninstall = null;
    fire();
    expect(reload).not.toHaveBeenCalled();
  });
});
