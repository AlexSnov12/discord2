/** Byte-level validation of sticker images (the extension and declared type are never trusted). */

export interface ImageInfo {
  mime: 'image/webp' | 'image/png';
  ext: 'webp' | 'png';
  animated: boolean;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniffImage(buf: Buffer): ImageInfo | null {
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    if (buf.readUInt32LE(4) + 8 > buf.length) return null; // truncated
    const fourcc = buf.toString('latin1', 12, 16);
    if (fourcc !== 'VP8 ' && fourcc !== 'VP8L' && fourcc !== 'VP8X') return null;
    let animated = false;
    if (fourcc === 'VP8X' && buf.length >= 21) animated = (buf[20]! & 0x02) !== 0;
    return { mime: 'image/webp', ext: 'webp', animated };
  }
  if (buf.length >= 33 && buf.subarray(0, 8).equals(PNG_SIG) && buf.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', ext: 'png', animated: buf.includes('acTL') };
  }
  return null;
}
