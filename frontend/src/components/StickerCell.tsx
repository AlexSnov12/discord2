import { useEffect, useRef, useState } from "react";
import { Star, Volume2 } from "lucide-react";
import { stickerImageUrl } from "../api/client.js";
import type { StickerInfo } from "../types/discord.js";

/** True when the canvas got at least a few visible pixels (sampled; tainted canvases count as drawn). */
function canvasHasInk(ctx: CanvasRenderingContext2D, size: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, size, size).data;
    const step = Math.max(4, Math.floor(data.length / 4 / 2048) * 4);
    for (let i = 3; i < data.length; i += step) if (data[i]! > 8) return true;
    return false;
  } catch {
    return true;
  }
}

// One observer for all open pickers. The viewport intersection also clips each
// thumbnail against its scrolling grid (including the horizontal call bar).
const thumbnailListeners = new Map<Element, (visible: boolean) => void>();
let thumbnailObserver: IntersectionObserver | null = null;

function observeThumbnail(
  node: Element,
  listener: (visible: boolean) => void,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    listener(true);
    return () => undefined;
  }
  if (!thumbnailObserver) {
    const observer = new IntersectionObserver((entries) => {
      if (thumbnailObserver !== observer) return;
      for (const entry of entries)
        thumbnailListeners.get(entry.target)?.(entry.isIntersecting);
    });
    thumbnailObserver = observer;
  }
  thumbnailListeners.set(node, listener);
  thumbnailObserver.observe(node);
  return () => {
    thumbnailObserver?.unobserve(node);
    thumbnailListeners.delete(node);
    if (thumbnailListeners.size === 0) {
      thumbnailObserver?.disconnect();
      thumbnailObserver = null;
    }
  };
}

/**
 * Animated stickers show a single still frame (drawn once on a canvas) so a grid of dozens
 * of animations does not burn CPU; the real animation plays only while hovered/focused.
 *
 * Chromium may hand `onload` an animated WebP whose first frame is not decoded yet: drawing it
 * then leaves the canvas blank (an empty cell with only the star). So the frame is decoded first,
 * the result is checked, retried once on the next frame, and if it is still blank the plain
 * `<img>` is shown instead. `resolution` changes redraw the still at the new cell size.
 */
export function StickerThumb({
  sticker,
  resolution = 0,
  active = true,
}: {
  sticker: StickerInfo;
  resolution?: number;
  active?: boolean;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [intersecting, setIntersecting] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [failedSticker, setFailedSticker] = useState<string | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animated = sticker.animated;
  const visible = active && intersecting;
  const live = visible && animated && (hovered || focused);
  const stillFailed = failedSticker === sticker.id;

  useEffect(() => {
    const thumb = thumbRef.current;
    if (!thumb) return;
    return observeThumbnail(thumb, setIntersecting);
  }, []);

  useEffect(() => {
    const button = thumbRef.current?.closest("button");
    if (!button || !animated) return;
    // Preserve keyboard previews without leaving an animation running merely
    // because a mouse click gave the button focus.
    const focus = () => setFocused(button.matches(":focus-visible"));
    const blur = () => setFocused(false);
    if (document.activeElement === button) focus();
    button.addEventListener("focus", focus);
    button.addEventListener("blur", blur);
    return () => {
      button.removeEventListener("focus", focus);
      button.removeEventListener("blur", blur);
    };
  }, [animated]);

  useEffect(() => {
    if (!visible) setHovered(false);
  }, [visible]);

  useEffect(() => {
    if (!animated || !visible || stillFailed) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext?.("2d") ?? null;
    if (!canvas || !ctx) {
      setFailedSticker(sticker.id);
      return;
    }
    let cancelled = false;
    let raf = 0;
    const img = new Image();
    const releaseImage = () => {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute?.("src");
    };
    const paint = (): boolean => {
      const dpr = window.devicePixelRatio || 1;
      const size = Math.min(
        512,
        Math.max(72, Math.round((canvas.clientWidth || 72) * dpr)),
      );
      canvas.width = size;
      canvas.height = size;
      const nw = img.naturalWidth || size;
      const nh = img.naturalHeight || size;
      const scale = Math.min(size / nw, size / nh);
      const w = nw * scale;
      const h = nh * scale;
      try {
        ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
        return canvasHasInk(ctx, size);
      } catch {
        return false;
      }
    };
    const finish = () => {
      if (cancelled) return;
      if (paint()) {
        releaseImage();
        return;
      }
      raf = window.requestAnimationFrame(() => {
        if (cancelled) return;
        if (!paint()) setFailedSticker(sticker.id);
        releaseImage();
      });
    };
    img.onload = () => {
      if (cancelled) return;
      if (typeof img.decode === "function") img.decode().then(finish, finish);
      else finish();
    };
    img.onerror = () => {
      if (!cancelled) setFailedSticker(sticker.id);
      releaseImage();
    };
    img.src = stickerImageUrl(sticker.id);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
      releaseImage();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [animated, visible, stillFailed, sticker.id, resolution]);

  return (
    <span
      ref={thumbRef}
      className="sticker-thumb"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {visible && animated && !stillFailed && (
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className={live ? "sticker-thumb-still-hidden" : undefined}
        />
      )}
      {visible && (!animated || live || stillFailed) && (
        <img
          src={stickerImageUrl(sticker.id)}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
        />
      )}
    </span>
  );
}

interface StickerCellProps {
  sticker: StickerInfo;
  /** Tooltip (usually the pack or author name). */
  title?: string;
  /** Accessible name of the main button. */
  label?: string;
  favorite?: boolean;
  /** Without it the cell has no star (e.g. a selection grid). */
  onToggleFavorite?: (value: boolean) => void;
  onActivate: () => void;
  /** Set for selectable grids (edit mode, pack editor): the cell reads as a toggle. */
  pressed?: boolean;
  disabled?: boolean;
  resolution?: number;
  active?: boolean;
}

/**
 * One sticker in a grid: the thumbnail button and the favorite star. Right click or a long press
 * on touch screens also toggles the favorite. Shared by the picker and the Stickers activity.
 */
export function StickerCell({
  sticker: s,
  title,
  label = "Sticker",
  favorite = false,
  onToggleFavorite,
  onActivate,
  pressed,
  disabled,
  resolution,
  active,
}: StickerCellProps) {
  const pressTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(pressTimer.current), []);
  return (
    <div
      className="sticker-item"
      onContextMenu={(e) => {
        if (!onToggleFavorite) return;
        e.preventDefault();
        onToggleFavorite(!favorite);
      }}
      onPointerDown={(e) => {
        if (e.pointerType !== "touch" || !onToggleFavorite) return;
        window.clearTimeout(pressTimer.current);
        pressTimer.current = window.setTimeout(
          () => onToggleFavorite(!favorite),
          600,
        );
      }}
      onPointerUp={() => window.clearTimeout(pressTimer.current)}
      onPointerLeave={() => window.clearTimeout(pressTimer.current)}
      onPointerCancel={() => window.clearTimeout(pressTimer.current)}
    >
      <button
        type="button"
        className="sticker-cell"
        aria-label={label}
        title={title}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onActivate}
      >
        <StickerThumb sticker={s} resolution={resolution} active={active} />
        {s.hasSound && (
          <Volume2
            size={12}
            className="sticker-sound-badge"
            aria-label="Con sonido"
          />
        )}
      </button>
      {onToggleFavorite && (
        <button
          type="button"
          className={`sticker-fav ${favorite ? "on" : ""}`}
          aria-label={favorite ? "Quitar de favoritos" : "Añadir a favoritos"}
          aria-pressed={favorite}
          title={favorite ? "Quitar de favoritos" : "Añadir a favoritos"}
          onClick={() => onToggleFavorite(!favorite)}
        >
          <Star size={12} fill={favorite ? "currentColor" : "none"} />
        </button>
      )}
    </div>
  );
}
