import { Children, isValidElement, useMemo, useRef, type CSSProperties, type ReactNode } from 'react';
import { bestFit } from '../utils/stageLayout.js';
import { useElementSize } from '../utils/useElementSize.js';

export { useElementSize } from '../utils/useElementSize.js';

export interface AdaptiveGridProps {
  children: ReactNode;
  gap?: number;
  aspect?: number;
  maxTileWidth?: number;
  className?: string;
  ariaLabel?: string;
}

/**
 * Cuadrícula adaptativa estilo Discord: mide su contenedor y centra las tarjetas
 * con el mayor tamaño posible que respete la relación de aspecto sin desbordar.
 */
export function AdaptiveGrid({
  children,
  gap = 12,
  aspect = 16 / 9,
  maxTileWidth,
  className = '',
  ariaLabel,
}: AdaptiveGridProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const size = useElementSize(containerRef);
  const items = Children.toArray(children);
  const count = items.length;
  const fit = useMemo(
    () => bestFit(count, size.width, size.height, gap, aspect, maxTileWidth),
    [count, size.width, size.height, gap, aspect, maxTileWidth],
  );

  const hasFit = fit.cols > 0 && fit.tileWidth > 0 && fit.tileHeight > 0;
  const rowWidth = hasFit ? fit.cols * fit.tileWidth + gap * Math.max(0, fit.cols - 1) : 0;

  const innerStyle: CSSProperties = hasFit
    ? ({
        gap: `${gap}px`,
        maxWidth: `min(100%, ${Math.ceil(rowWidth) + 1}px)`,
        '--tile-w': `${fit.tileWidth}px`,
        '--tile-h': `${fit.tileHeight}px`,
      } as CSSProperties)
    : { gap: `${gap}px` };

  return (
    <div
      ref={containerRef}
      className={`adaptive-grid ${className}`.trim()}
      aria-label={ariaLabel}
      data-cols={fit.cols}
      data-rows={fit.rows}
    >
      <div className="adaptive-grid-inner" style={innerStyle}>
        {items.map((child, idx) => (
          <div
            key={isValidElement(child) && child.key !== null ? child.key : idx}
            className="adaptive-grid-item"
          >
            {child}
          </div>
        ))}
      </div>
    </div>
  );
}
