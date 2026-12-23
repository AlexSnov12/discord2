import { useEffect, useState } from 'react';

/**
 * Punto de corte del cajón lateral (docs/DISENO.md §6): por debajo, la app se maqueta para móvil.
 * Tiene que coincidir con el `@media (max-width: 720px)` de `styles/mixtape.css` y `styles/movil.css`.
 */
export const NARROW_QUERY = '(max-width: 720px)';

/** ¿La ventana es estrecha (móvil o ventana muy pequeña) en este momento? */
export function isNarrowScreen(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches;
}

/**
 * Igual que `isNarrowScreen`, pero se repinta al cruzar el punto de corte (girar el móvil, redimensionar).
 * Úsalo solo para lo que CSS no puede hacer (textos o estados distintos); la maquetación va en CSS.
 */
export function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(isNarrowScreen);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return narrow;
}
