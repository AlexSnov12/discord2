import { useLayoutEffect, useState, type RefObject } from 'react';
import { getFullscreenElement } from './fullscreenStage.js';

type PopoverElement = HTMLElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

/**
 * Mantiene unos elementos flotantes visibles por encima de otro elemento a pantalla completa.
 *
 * Con la Fullscreen API solo se pinta el elemento a pantalla completa (y lo que contiene), así
 * que ningún z-index sirve. Mientras haya otro elemento a pantalla completa, estos elementos se
 * vuelven `popover="manual"` y se abren con showPopover() DESPUÉS de entrar: pasan a la top
 * layer, por encima, sin moverse en el DOM (un iframe reparentado se recargaría). Se abren en
 * el orden dado (el último queda encima). Al salir de pantalla completa se cierran y pierden
 * el atributo: vuelven a su apilado normal (z-index), sin tapar modales ni menús.
 *
 * Devuelve si ahora mismo están en la top layer.
 */
export function useTopLayerWhileFullscreen(
  active: boolean,
  refs: ReadonlyArray<RefObject<HTMLElement | null>>,
): boolean {
  const [inTopLayer, setInTopLayer] = useState(false);

  useLayoutEffect(() => {
    if (!active) {
      setInTopLayer(false);
      return;
    }
    const els = refs.map((r) => r.current).filter((el): el is PopoverElement => Boolean(el));
    // Sin Popover API (navegadores viejos): se quedan en su sitio con z-index.
    if (els.length === 0 || !els.every((el) => typeof el.showPopover === 'function')) return;

    const open = new Set<PopoverElement>();
    const close = () => {
      for (const el of els) {
        if (open.has(el)) {
          try {
            el.hidePopover?.();
          } catch {
            // Ya estaba cerrado (p. ej. lo cerró el navegador al salir de pantalla completa).
          }
        }
        el.removeAttribute('popover');
      }
      open.clear();
    };

    const sync = () => {
      const fs = getFullscreenElement();
      // Si lo que está a pantalla completa es el propio mini reproductor (o lo contiene), nada.
      const want = Boolean(fs) && !els.some((el) => el === fs || el.contains(fs) || fs!.contains(el));
      // Cerrar y volver a abrir: el último en abrirse queda encima del nuevo elemento a pantalla completa.
      close();
      if (want) {
        for (const el of els) {
          el.setAttribute('popover', 'manual');
          try {
            el.showPopover!();
            open.add(el);
          } catch {
            el.removeAttribute('popover');
          }
        }
      }
      setInTopLayer(open.size > 0);
    };

    sync();
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
      close();
      setInTopLayer(false);
    };
    // refs es una lista estable de refs creadas con useRef: basta con depender de `active`.
  }, [active]);

  return inTopLayer;
}
