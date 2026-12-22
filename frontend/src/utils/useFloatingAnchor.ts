import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';

/**
 * Controles fijos de la parte baja de cada vista que un elemento flotante no debe tapar:
 * composer del chat, barra de la llamada, dock de voz, transporte del cine y la barra de
 * la playlist en segundo plano.
 */
export const FLOATING_AVOID_SELECTOR =
  '.chat-composer, .voice-controls, .voice-dock, .transport-bar, .playlist-mini-bar';

const GAP_PX = 12;

export interface FloatingAnchor {
  right: number;
  bottom: number;
}

/**
 * Calcula dónde colocar un elemento `position: fixed` en la esquina inferior derecha del
 * contenedor de vistas (el padre de `ownerRef`), por encima del control fijo más alto
 * (ver FLOATING_AVOID_SELECTOR). Se recalcula al redimensionar y cuando cambia la vista.
 * Devuelve las variables CSS `--float-right` y `--float-bottom` en píxeles.
 */
export function useFloatingAnchor(
  active: boolean,
  ownerRef: RefObject<HTMLElement | null>,
  heightRef?: RefObject<HTMLElement | null>,
): CSSProperties | undefined {
  const [anchor, setAnchor] = useState<FloatingAnchor | null>(null);

  useLayoutEffect(() => {
    if (!active) {
      setAnchor(null);
      return;
    }
    const owner = ownerRef.current;
    const stage = owner?.parentElement;
    if (!owner || !stage) return;

    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = stage.getBoundingClientRect();
      let floor = box.bottom;
      stage.querySelectorAll<HTMLElement>(FLOATING_AVOID_SELECTOR).forEach((el) => {
        // Los controles del propio panel (oculto fuera de pantalla) no cuentan.
        if (owner.contains(el)) return;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.top > box.top && r.top < floor) floor = r.top;
      });
      const viewportW = window.innerWidth || document.documentElement.clientWidth;
      const viewportH = window.innerHeight || document.documentElement.clientHeight;
      let bottom = Math.max(GAP_PX, viewportH - floor + GAP_PX);
      // Si no cabe encima de los controles (ventana muy baja), no sube por encima de la vista.
      const height = (owner.offsetHeight || 0) + (heightRef?.current?.offsetHeight || 0);
      if (height > 0) bottom = Math.max(GAP_PX, Math.min(bottom, viewportH - box.top - height - GAP_PX));
      const right = Math.max(GAP_PX, viewportW - box.right + GAP_PX);
      setAnchor((prev) => (prev && prev.right === right && prev.bottom === bottom ? prev : { right, bottom }));
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(measure);
    };

    measure();
    window.addEventListener('resize', schedule);
    // Cambio de vista, composer que crece, dock que aparece: basta con volver a medir.
    const mutations = new MutationObserver(schedule);
    mutations.observe(stage, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    resize?.observe(stage);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      mutations.disconnect();
      resize?.disconnect();
    };
  }, [active, ownerRef, heightRef]);

  if (!active || !anchor) return undefined;
  return { '--float-right': `${anchor.right}px`, '--float-bottom': `${anchor.bottom}px` } as CSSProperties;
}
