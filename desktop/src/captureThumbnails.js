'use strict';

const DEFAULT_THUMBNAIL_SIZE = Object.freeze({ width: 320, height: 180 });

function encodeThumbnail(image) {
  if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return '';
  if (typeof image.toJPEG === 'function') {
    const buf = image.toJPEG(75);
    if (buf && buf.length > 0) return `data:image/jpeg;base64,${buf.toString('base64')}`;
  }
  if (typeof image.toDataURL === 'function') {
    return image.toDataURL() || '';
  }
  return '';
}

function parseWindowId(sourceId) {
  const match = /^window:(\d+)(?::|$)/.exec(String(sourceId || ''));
  return match ? `window:${match[1]}` : null;
}

/**
 * Queries Electron's `desktopCapturer` for screen and window thumbnails so the
 * web UI can show previews alongside the native engine's `list_capture_sources`.
 */
async function collectCaptureThumbnails({ desktopCapturer, thumbnailSize = DEFAULT_THUMBNAIL_SIZE } = {}) {
  if (!desktopCapturer || typeof desktopCapturer.getSources !== 'function') return [];
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize,
      fetchWindowIcons: false,
    });
    if (!Array.isArray(sources)) return [];
    let screenIdx = 0;
    return sources.map((src) => {
      const id = String(src.id || '');
      const isScreen = id.startsWith('screen:');
      const displayIndex = isScreen ? screenIdx++ : null;
      return {
        id,
        windowId: isScreen ? null : parseWindowId(id),
        displayIndex,
        name: typeof src.name === 'string' ? src.name : '',
        displayId: typeof src.display_id === 'string' ? src.display_id : '',
        thumbnailDataUrl: encodeThumbnail(src.thumbnail),
      };
    });
  } catch {
    return [];
  }
}

module.exports = { collectCaptureThumbnails, encodeThumbnail, parseWindowId };
