import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Check, RotateCcw, X } from 'lucide-react';
import type { CropRect } from '../utils/stickerImage.js';

interface StickerCropperProps {
  /** Image (or a video frame) to crop. */
  src: string;
  alt: string;
  /** A previous crop to start from. */
  initial?: CropRect | null;
  onUse: (crop: CropRect) => void;
  onCancel: () => void;
}

type Handle = 'nw' | 'ne' | 'sw' | 'se' | 'move';
interface Drag {
  handle: Handle | 'new';
  /** Fixed corner while drawing or resizing, in px of the image box. */
  ax: number;
  ay: number;
  /** Where a move started: pointer and rectangle, in px. */
  px: number;
  py: number;
  start: CropRect | null;
  before: CropRect | null;
}

/** Smallest selection kept when the pointer is released, in px on screen. */
const MIN_PX = 16;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * Screenshot-style cropper: the whole image, dimmed, in the chat's image viewer overlay. Drag a
 * rectangle (square by default; free with the «Libre» option or holding Shift), move it or resize
 * it by its corners, then confirm with «Usar» or start over with «Reintentar». Esc cancels.
 * Works with mouse and touch (pointer events).
 */
export function StickerCropper({ src, alt, initial = null, onUse, onCancel }: StickerCropperProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [rect, setRect] = useState<CropRect | null>(initial);
  const [free, setFree] = useState(false);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      previous?.focus?.();
    };
  }, []);

  const bounds = () => {
    const b = boxRef.current?.getBoundingClientRect();
    return b && b.width > 0 && b.height > 0 ? b : null;
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const b = bounds();
    if (!b) return;
    e.preventDefault();
    const px = clamp(e.clientX - b.left, 0, b.width);
    const py = clamp(e.clientY - b.top, 0, b.height);
    const handle = ((e.target as HTMLElement).closest?.('[data-handle]') as HTMLElement | null)?.dataset.handle as Handle | undefined;
    const r = rect && handle ? { x: rect.x * b.width, y: rect.y * b.height, w: rect.w * b.width, h: rect.h * b.height } : null;
    let drag: Drag;
    if (r && handle && handle !== 'move') {
      // Resize from the opposite corner.
      drag = {
        handle,
        ax: handle.includes('w') ? r.x + r.w : r.x,
        ay: handle.includes('n') ? r.y + r.h : r.y,
        px,
        py,
        start: rect,
        before: rect,
      };
    } else if (r && handle === 'move') {
      drag = { handle, ax: 0, ay: 0, px, py, start: rect, before: rect };
    } else {
      drag = { handle: 'new', ax: px, ay: py, px, py, start: null, before: rect };
      setRect(null);
    }
    dragRef.current = drag;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(true);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const b = bounds();
    if (!drag || !b) return;
    const px = clamp(e.clientX - b.left, 0, b.width);
    const py = clamp(e.clientY - b.top, 0, b.height);
    if (drag.handle === 'move' && drag.start) {
      const w = drag.start.w * b.width;
      const h = drag.start.h * b.height;
      const x = clamp(drag.start.x * b.width + px - drag.px, 0, b.width - w);
      const y = clamp(drag.start.y * b.height + py - drag.py, 0, b.height - h);
      setRect({ x: x / b.width, y: y / b.height, w: drag.start.w, h: drag.start.h });
      return;
    }
    let dx = px - drag.ax;
    let dy = py - drag.ay;
    if (!free && !e.shiftKey) {
      // Square in screen pixels is square in the image too (it is scaled evenly).
      const side = Math.min(Math.abs(dx), Math.abs(dy));
      dx = (dx < 0 ? -1 : 1) * side;
      dy = (dy < 0 ? -1 : 1) * side;
    }
    const x = dx < 0 ? drag.ax + dx : drag.ax;
    const y = dy < 0 ? drag.ay + dy : drag.ay;
    setRect({ x: x / b.width, y: y / b.height, w: Math.abs(dx) / b.width, h: Math.abs(dy) / b.height });
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    const b = bounds();
    setRect((r) => {
      if (!r || !b) return drag.before;
      const tooSmall = r.w * b.width < MIN_PX || r.h * b.height < MIN_PX;
      return tooSmall ? (drag.handle === 'new' ? drag.before : drag.start) : r;
    });
  };

  const use = () => {
    if (rect) onUse(rect);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    } else if (e.key === 'Enter' && rect && !dragging && (e.target as HTMLElement).tagName !== 'BUTTON') {
      e.preventDefault();
      use();
    }
  };

  const pct = (v: number) => `${v * 100}%`;
  const asking = Boolean(rect) && !dragging;

  return createPortal(
    <div
      ref={dialogRef}
      className="lightbox-overlay cropper-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Recortar el sticker"
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="lightbox-toolbar cropper-toolbar">
        <span className="cropper-hint">
          {rect ? 'Mueve el recuadro o tira de sus esquinas.' : 'Arrastra sobre la zona que será el sticker.'}
        </span>
        <div className="btn-group" role="group" aria-label="Forma del recorte">
          <button type="button" className={`btn-ghost btn-sm ${!free ? 'active' : ''}`} aria-pressed={!free} onClick={() => setFree(false)}>
            Cuadrado
          </button>
          <button
            type="button"
            className={`btn-ghost btn-sm ${free ? 'active' : ''}`}
            aria-pressed={free}
            onClick={() => setFree(true)}
            title="También manteniendo Mayús al arrastrar"
          >
            Libre
          </button>
        </div>
        <button type="button" className="lightbox-btn" onClick={onCancel} aria-label="Cancelar" title="Cancelar (Esc)">
          <X size={16} />
        </button>
      </div>
      <div className="lightbox-stage cropper-stage">
        <div
          ref={boxRef}
          className={`cropper-box${dragging ? ' is-dragging' : ''}`}
          data-testid="cropper-box"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <img
            src={src}
            alt={alt}
            className="cropper-image"
            draggable={false}
            onLoad={(e) => {
              // A previous free (non-square) crop reopens in free mode.
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
              if (initial && w > 0 && h > 0 && Math.abs(initial.w * w - initial.h * h) > 1) setFree(true);
            }}
          />
          <div className="cropper-clip" aria-hidden="true">
            {rect ? (
              <div className="cropper-hole" style={{ left: pct(rect.x), top: pct(rect.y), width: pct(rect.w), height: pct(rect.h) }} />
            ) : (
              <div className="cropper-shade" />
            )}
          </div>
          {rect && (
            <div
              className="cropper-frame"
              data-handle="move"
              data-testid="cropper-frame"
              style={{ left: pct(rect.x), top: pct(rect.y), width: pct(rect.w), height: pct(rect.h) }}
            >
              {(['nw', 'ne', 'sw', 'se'] as const).map((h) => (
                <span key={h} className={`cropper-handle cropper-handle-${h}`} data-handle={h} data-testid={`cropper-handle-${h}`} />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="cropper-confirm" aria-live="polite">
        {asking && (
          <>
            <span className="cropper-question">¿Está bien?</span>
            <button type="button" className="btn-primary btn-sm" onClick={use}>
              <Check size={14} /> Usar
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={() => setRect(null)}>
              <RotateCcw size={14} /> Reintentar
            </button>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
