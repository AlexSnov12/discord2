/**
 * Excalidraw loads its fonts from `window.EXCALIDRAW_ASSET_PATH` (falling back to a public
 * CDN). We serve them ourselves under /excalidraw-assets/ (copied by the Vite plugin in
 * vite.config.ts) so the board works without reaching third-party hosts. Import this module
 * before `@excalidraw/excalidraw`.
 */
declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

export const EXCALIDRAW_ASSET_BASE = '/excalidraw-assets/';

if (typeof window !== 'undefined' && !window.EXCALIDRAW_ASSET_PATH) {
  window.EXCALIDRAW_ASSET_PATH = `${window.location.origin}${EXCALIDRAW_ASSET_BASE}`;
}
