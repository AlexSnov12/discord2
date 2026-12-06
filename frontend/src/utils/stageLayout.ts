export interface GridFit {
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

const EMPTY_FIT: GridFit = { cols: 0, rows: 0, tileWidth: 0, tileHeight: 0 };

/**
 * Calcula filas y columnas que maximizan el tamaño de tarjetas con relación
 * de aspecto fija (16:9 por defecto) dentro de un contenedor sin excederlo.
 */
export function bestFit(
  count: number,
  width: number,
  height: number,
  gap: number,
  aspect = 16 / 9,
  maxTileWidth?: number,
): GridFit {
  const n = Math.floor(count);
  if (
    n <= 0 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(aspect) ||
    aspect <= 0
  ) {
    return EMPTY_FIT;
  }

  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : 0);
  const cap =
    maxTileWidth !== undefined && Number.isFinite(maxTileWidth) && maxTileWidth > 0
      ? maxTileWidth
      : Infinity;
  const preferWide = width >= height;

  let best: GridFit | null = null;
  let bestWaste = Infinity;

  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const availW = (width - safeGap * (cols - 1)) / cols;
    const availH = (height - safeGap * (rows - 1)) / rows;
    if (availW <= 0 || availH <= 0) continue;

    const rawW = Math.min(availW, availH * aspect, cap);
    if (rawW <= 0) continue;

    // Redondear hacia abajo a píxeles enteros evita que errores de coma flotante
    // hagan desbordar el ancho/alto del contenedor.
    const tileWidth = rawW >= 1 ? Math.floor(rawW) : rawW;
    const tileHeight = Math.min(tileWidth / aspect, availH);
    const waste = cols * rows - n;

    if (!best) {
      best = { cols, rows, tileWidth, tileHeight };
      bestWaste = waste;
      continue;
    }

    const diff = tileWidth - best.tileWidth;
    if (diff > 1e-6) {
      best = { cols, rows, tileWidth, tileHeight };
      bestWaste = waste;
    } else if (Math.abs(diff) <= 1e-6) {
      // A igual tamaño (p. ej. al tocar maxTileWidth): menos huecos vacíos y,
      // si sigue empatado, orientación acorde al contenedor.
      if (waste < bestWaste) {
        best = { cols, rows, tileWidth, tileHeight };
        bestWaste = waste;
      } else if (waste === bestWaste) {
        const candidateFitsOrientation = preferWide ? cols >= rows : rows >= cols;
        const bestFitsOrientation = preferWide ? best.cols >= best.rows : best.rows >= best.cols;
        if (candidateFitsOrientation && !bestFitsOrientation) {
          best = { cols, rows, tileWidth, tileHeight };
        }
      }
    }
  }

  return best ?? EMPTY_FIT;
}
