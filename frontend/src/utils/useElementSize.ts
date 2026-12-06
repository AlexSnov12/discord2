import { useLayoutEffect, useState, type RefObject } from 'react';

export interface ElementSize {
  width: number;
  height: number;
}

function readElementSize(el: HTMLElement): ElementSize {
  const rect = el.getBoundingClientRect();
  return {
    width: el.clientWidth || rect.width || 0,
    height: el.clientHeight || rect.height || 0,
  };
}

/**
 * Mide el tamaño de un elemento mediante ResizeObserver, con respaldo seguro
 * si ResizeObserver no está disponible (por ejemplo, en entornos jsdom).
 */
export function useElementSize<T extends HTMLElement>(
  ref: RefObject<T | null>,
  active = true,
): ElementSize {
  const [size, setSize] = useState<ElementSize>({ width: 0, height: 0 });

  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;

    const update = (width: number, height: number) => {
      setSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };

    const initial = readElementSize(el);
    update(initial.width, initial.height);

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const { width, height } = entry.contentRect;
        update(width, height);
      });
      observer.observe(el);
      return () => observer.disconnect();
    }

    const onResize = () => {
      const next = readElementSize(el);
      update(next.width, next.height);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [ref, active]);

  return size;
}
