import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Download, ExternalLink, Maximize2, Minus, Plus, X } from 'lucide-react';

interface ImageLightboxProps {
  src: string;
  alt: string;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
const ZOOM_STEP = 1.25;
const PAN_STEP = 60;
const DRAG_THRESHOLD = 4;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Small Discord-style overlay with zoom (wheel, buttons, keys), drag-to-pan and double-click toggle. */
export function ImageLightbox({ src, alt, onClose }: ImageLightboxProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const justDraggedRef = useRef(false);

  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [fitted, setFitted] = useState(true);
  const [dragging, setDragging] = useState(false);

  // Remember what had focus to restore it, and lock page scroll while open.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeBtnRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      previous?.focus?.();
    };
  }, []);

  const computeFit = useCallback(() => {
    if (!natural || natural.w === 0 || natural.h === 0) return 1;
    const stage = stageRef.current;
    const maxW = (stage?.clientWidth || window.innerWidth) * 0.94;
    const maxH = (stage?.clientHeight || window.innerHeight * 0.8) * 0.94;
    return Math.min(1, maxW / natural.w, maxH / natural.h);
  }, [natural]);

  useLayoutEffect(() => {
    const next = computeFit();
    if (fitted) {
      setScale(next);
      setOffset({ x: 0, y: 0 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [natural]);

  useEffect(() => {
    const onResize = () => {
      const next = computeFit();
      if (fitted) setScale(next);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [computeFit, fitted]);

  const zoomTo = useCallback(
    (target: number, focus?: { x: number; y: number }) => {
      const next = clamp(target, Math.min(MIN_SCALE, computeFit()), MAX_SCALE);
      setScale((current) => {
        if (focus) {
          const ratio = next / current;
          setOffset((o) => ({ x: focus.x - (focus.x - o.x) * ratio, y: focus.y - (focus.y - o.y) * ratio }));
        }
        return next;
      });
      setFitted(false);
    },
    [computeFit],
  );

  const showFit = useCallback(() => {
    setScale(computeFit());
    setOffset({ x: 0, y: 0 });
    setFitted(true);
  }, [computeFit]);

  const showActual = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setFitted(false);
  }, []);

  // Wheel zoom around the pointer (needs a non-passive listener to block page scroll).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const focus = { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 };
      const factor = e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      zoomTo(scale * factor, focus);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [scale, zoomTo]);

  const toggleZoom = () => {
    if (Math.abs(scale - 1) < 0.01) showFit();
    else showActual();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      case '+':
      case '=':
        e.preventDefault();
        zoomTo(scale * ZOOM_STEP);
        return;
      case '-':
      case '_':
        e.preventDefault();
        zoomTo(scale / ZOOM_STEP);
        return;
      case '0':
        e.preventDefault();
        showFit();
        return;
      case '1':
        e.preventDefault();
        showActual();
        return;
      case 'ArrowLeft':
        e.preventDefault();
        setOffset((o) => ({ ...o, x: o.x + PAN_STEP }));
        return;
      case 'ArrowRight':
        e.preventDefault();
        setOffset((o) => ({ ...o, x: o.x - PAN_STEP }));
        return;
      case 'ArrowUp':
        e.preventDefault();
        setOffset((o) => ({ ...o, y: o.y + PAN_STEP }));
        return;
      case 'ArrowDown':
        e.preventDefault();
        setOffset((o) => ({ ...o, y: o.y - PAN_STEP }));
        return;
      case 'Tab': {
        const focusable = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>('button, a[href]') ?? [],
        );
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement;
        if (e.shiftKey && (active === first || active === dialogRef.current)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      default:
    }
  };

  const onPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
    dragRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > DRAG_THRESHOLD) drag.moved = true;
    setOffset({ x: drag.ox + dx, y: drag.oy + dy });
  };
  const endDrag = (e: PointerEvent<HTMLImageElement>) => {
    if (!dragRef.current) return;
    justDraggedRef.current = dragRef.current.moved;
    dragRef.current = null;
    setDragging(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const onBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (justDraggedRef.current) {
      justDraggedRef.current = false;
      return;
    }
    onClose();
  };

  const percent = Math.round(scale * 100);

  return createPortal(
    <div
      ref={dialogRef}
      className="lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Vista ampliada: ${alt}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="lightbox-toolbar">
        <span className="lightbox-zoom" aria-live="polite" data-testid="lightbox-zoom">
          {percent}%
        </span>
        <button type="button" className="lightbox-btn" onClick={() => zoomTo(scale / ZOOM_STEP)} aria-label="Alejar" title="Alejar (−)">
          <Minus size={16} />
        </button>
        <button type="button" className="lightbox-btn" onClick={() => zoomTo(scale * ZOOM_STEP)} aria-label="Acercar" title="Acercar (+)">
          <Plus size={16} />
        </button>
        <button type="button" className="lightbox-btn" onClick={showFit} aria-label="Ajustar a pantalla" title="Ajustar (0)">
          <Maximize2 size={16} />
        </button>
        <a className="lightbox-btn" href={src} target="_blank" rel="noopener noreferrer" aria-label="Abrir original" title="Abrir original">
          <ExternalLink size={16} />
        </a>
        <a className="lightbox-btn" href={src} download aria-label="Descargar" title="Descargar">
          <Download size={16} />
        </a>
        <button ref={closeBtnRef} type="button" className="lightbox-btn" onClick={onClose} aria-label="Cerrar" title="Cerrar (Esc)">
          <X size={16} />
        </button>
      </div>
      <div ref={stageRef} className="lightbox-stage" onClick={onBackdropClick}>
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          className={`lightbox-image${dragging ? ' dragging' : ''}`}
          style={{
            width: natural && natural.w > 0 ? natural.w : undefined,
            height: natural && natural.h > 0 ? natural.h : undefined,
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
          draggable={false}
          onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          onDoubleClick={toggleZoom}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      </div>
    </div>,
    document.body,
  );
}
