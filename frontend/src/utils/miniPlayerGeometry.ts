import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useFloatingAnchor } from './useFloatingAnchor.js';

/**
 * Posición y tamaño del mini reproductor de la playlist: esquina superior izquierda del vídeo
 * (x, y) y ancho (w) en píxeles de la ventana. El alto sale de la proporción del vídeo; la
 * barra de controles va debajo. Se recuerda por navegador (localStorage), nunca en el servidor.
 */
export interface MiniGeometry {
  x: number;
  y: number;
  w: number;
}

export interface Viewport {
  w: number;
  h: number;
}

export const MINI_GEOMETRY_KEY = 'discord2.playlistMini';
export const MINI_MIN_W = 200;
/** Ancho máximo: 60 % de la ventana (y que el alto no pase del 70 %). */
const MAX_W_RATIO = 0.6;
const MAX_H_RATIO = 0.7;
/** Margen con los bordes de la ventana. */
export const MINI_EDGE = 8;
/** Alto de la barra (--mx-control-h-sm) si aún no se puede medir. */
export const MINI_BAR_H = 32;
/** Paso del teclado al cambiar el tamaño. */
export const MINI_STEP = 20;
export const DEFAULT_ASPECT = 16 / 9;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

export function readViewport(): Viewport {
  return {
    w: window.innerWidth || document.documentElement.clientWidth,
    h: window.innerHeight || document.documentElement.clientHeight,
  };
}

/** Ancho por defecto, como los puntos de corte de DISENO (≤720 y ≤480 px). */
export function defaultMiniWidth(vp: Viewport): number {
  if (vp.w <= 480) return 200;
  if (vp.w <= 720) return 240;
  return 320;
}

export function miniWidthBounds(aspect: number, barH: number, vp: Viewport): { min: number; max: number } {
  // Lo que cabe en la ventana manda sobre el mínimo (ventanas diminutas).
  const fit = Math.min(vp.w - 2 * MINI_EDGE, (vp.h - 2 * MINI_EDGE - barH) * aspect);
  const max = Math.min(fit, Math.max(MINI_MIN_W, Math.min(vp.w * MAX_W_RATIO, (vp.h * MAX_H_RATIO - barH) * aspect)));
  return { min: Math.min(MINI_MIN_W, fit), max: Math.max(0, max) };
}

/** Ajusta el tamaño a sus límites y mete el mini reproductor (vídeo + barra) en la ventana. */
export function clampMiniGeometry(g: MiniGeometry, aspect: number, barH: number, vp: Viewport): MiniGeometry {
  const { min, max } = miniWidthBounds(aspect, barH, vp);
  const w = Math.round(clamp(g.w, min, max));
  const h = w / aspect;
  return {
    w,
    x: Math.round(clamp(g.x, MINI_EDGE, vp.w - MINI_EDGE - w)),
    y: Math.round(clamp(g.y, MINI_EDGE, vp.h - MINI_EDGE - h - barH)),
  };
}

/** Cambia el ancho dejando fija la esquina inferior derecha del vídeo (el tirador va arriba a la izquierda). */
export function resizeMiniGeometry(
  g: MiniGeometry,
  nextW: number,
  aspect: number,
  barH: number,
  vp: Viewport,
): MiniGeometry {
  const { min, max } = miniWidthBounds(aspect, barH, vp);
  const w = Math.round(clamp(nextW, min, max));
  const right = g.x + g.w;
  const bottom = g.y + g.w / aspect;
  return clampMiniGeometry({ w, x: right - w, y: bottom - w / aspect }, aspect, barH, vp);
}

export function loadMiniGeometry(): MiniGeometry | null {
  try {
    const raw = window.localStorage.getItem(MINI_GEOMETRY_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<MiniGeometry>;
    if ([v.x, v.y, v.w].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return { x: v.x!, y: v.y!, w: v.w! };
    }
  } catch {
    // Valor corrupto o almacenamiento no disponible: posición por defecto.
  }
  return null;
}

export function saveMiniGeometry(g: MiniGeometry) {
  try {
    window.localStorage.setItem(MINI_GEOMETRY_KEY, JSON.stringify(g));
  } catch {
    // Sin almacenamiento (modo privado): solo dura esta sesión.
  }
}

interface DragState {
  mode: 'move' | 'resize';
  pointerId: number;
  startX: number;
  startY: number;
  from: MiniGeometry;
}

/**
 * Mini reproductor movible y redimensionable. Mientras el usuario no lo mueva ni lo
 * redimensione, se coloca en la esquina inferior derecha de las vistas (useFloatingAnchor);
 * después se queda donde lo dejó, siempre dentro de la ventana.
 */
export function useMiniPlayerGeometry({
  active,
  aspect,
  ownerRef,
  barRef,
}: {
  active: boolean;
  aspect: number;
  ownerRef: RefObject<HTMLElement | null>;
  barRef: RefObject<HTMLElement | null>;
}) {
  const [saved, setSaved] = useState<MiniGeometry | null>(loadMiniGeometry);
  const [live, setLive] = useState<MiniGeometry | null>(null);
  const [vp, setVp] = useState<Viewport>(readViewport);
  const drag = useRef<DragState | null>(null);

  useEffect(() => {
    if (!active) return;
    // Al cambiar el tamaño de la ventana se recoloca para no salirse (sin tocar lo guardado).
    const onResize = () => setVp(readViewport());
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [active]);

  const anchor = useFloatingAnchor(active && !saved, ownerRef, barRef);
  const barH = barRef.current?.offsetHeight || MINI_BAR_H;

  let base: MiniGeometry;
  if (live) base = live;
  else if (saved) base = saved;
  else {
    const w = defaultMiniWidth(vp);
    base = {
      w,
      x: vp.w - (anchor?.right ?? MINI_EDGE) - w,
      y: vp.h - (anchor?.bottom ?? MINI_EDGE) - barH - w / aspect,
    };
  }
  const geometry = clampMiniGeometry(base, aspect, barH, vp);
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;

  const commit = useCallback((g: MiniGeometry) => {
    setSaved(g);
    saveMiniGeometry(g);
  }, []);

  const start = (mode: DragState['mode']) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    // En la barra, los botones siguen siendo botones: no empiezan un arrastre.
    if (mode === 'move' && (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    // El tirador vive dentro de la barra: que no arranque también un arrastre.
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { mode, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, from: geometryRef.current };
    setLive(geometryRef.current);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (d.mode === 'move') {
      setLive(clampMiniGeometry({ ...d.from, x: d.from.x + dx, y: d.from.y + dy }, aspect, barH, vp));
    } else {
      // Tirador arriba a la izquierda: hacia fuera agranda. Manda el eje que más se movió.
      const grow = Math.max(-dx, -dy * aspect);
      setLive(resizeMiniGeometry(d.from, d.from.w + grow, aspect, barH, vp));
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    commit(geometryRef.current);
    setLive(null);
  };

  const { min, max } = miniWidthBounds(aspect, barH, vp);
  const onResizeKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    const g = geometryRef.current;
    let next: number | null = null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight' || e.key === '+' || e.key === '=') next = g.w + MINI_STEP;
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === '-') next = g.w - MINI_STEP;
    else if (e.key === 'Home') next = min;
    else if (e.key === 'End') next = max;
    if (next === null) return;
    e.preventDefault();
    commit(resizeMiniGeometry(g, next, aspect, barH, vp));
  };

  const style = {
    '--mini-x': `${geometry.x}px`,
    '--mini-y': `${geometry.y}px`,
    '--mini-w': `${geometry.w}px`,
    '--mini-h': `${Math.round(geometry.w / aspect)}px`,
  } as CSSProperties;

  return {
    style,
    geometry,
    dragging: live !== null,
    moveHandlers: {
      onPointerDown: start('move'),
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
    },
    resizeHandlers: {
      onPointerDown: start('resize'),
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onKeyDown: onResizeKey,
    },
    widthBounds: { min: Math.round(min), max: Math.round(max) },
  };
}
