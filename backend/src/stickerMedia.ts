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

/** Pixel size declared in a WebP header (VP8, VP8L or VP8X), or null when it cannot be read. */
export function webpSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  const fourcc = buf.toString('latin1', 12, 16);
  if (fourcc === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (fourcc === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const b = buf.readUInt32LE(21);
    return { width: 1 + (b & 0x3fff), height: 1 + ((b >>> 14) & 0x3fff) };
  }
  if (fourcc === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  return null;
}

export interface AudioInfo {
  mime: 'audio/mpeg' | 'audio/ogg' | 'audio/mp4';
  ext: 'mp3' | 'ogg' | 'm4a';
  durationMs: number;
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export function mp3Duration(buf: Buffer): number | null {
  let pos = 0;
  if (buf.toString('latin1', 0, 3) === 'ID3' && buf.length >= 10) {
    pos = 10 + ((buf[6]! & 0x7f) << 21 | (buf[7]! & 0x7f) << 14 | (buf[8]! & 0x7f) << 7 | (buf[9]! & 0x7f));
  }
  // Find the first valid MPEG-audio frame header.
  for (; pos + 4 <= buf.length && pos < 64 * 1024; pos++) {
    if (buf[pos] !== 0xff || (buf[pos + 1]! & 0xe0) !== 0xe0) continue;
    const version = (buf[pos + 1]! >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (buf[pos + 1]! >> 1) & 3; // 1 = Layer III
    const bitrateIdx = buf[pos + 2]! >> 4;
    const rateIdx = (buf[pos + 2]! >> 2) & 3;
    if (version === 1 || layer !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) continue;
    const bitrate = (version === 3 ? MP3_BITRATES_V1_L3 : MP3_BITRATES_V2_L3)[bitrateIdx]! * 1000;
    const sampleRate = MP3_RATES[version]![rateIdx]!;
    const samplesPerFrame = version === 3 ? 1152 : 576;
    // VBR files carry the frame count in a Xing/Info header after the side info.
    const sideInfo = version === 3 ? ((buf[pos + 3]! >> 6) === 3 ? 17 : 32) : (buf[pos + 3]! >> 6) === 3 ? 9 : 17;
    const xing = pos + 4 + sideInfo;
    const tag = buf.toString('latin1', xing, xing + 4);
    if ((tag === 'Xing' || tag === 'Info') && xing + 12 <= buf.length && (buf[xing + 7]! & 1)) {
      return Math.round((buf.readUInt32BE(xing + 8) * samplesPerFrame * 1000) / sampleRate);
    }
    return Math.round(((buf.length - pos) * 8 * 1000) / bitrate);
  }
  return null;
}

export function oggDuration(buf: Buffer): number | null {
  if (buf.length < 64) return null;
  const firstLen = 27 + buf[26]!;
  const first = buf.subarray(firstLen, firstLen + (buf.length > 300 ? 300 : buf.length));
  let sampleRate = 0;
  let preSkip = 0;
  const head = buf.indexOf('OpusHead');
  if (head >= 0 && head < 200) {
    sampleRate = 48000;
    preSkip = buf.readUInt16LE(head + 10);
  } else {
    const v = buf.indexOf('\x01vorbis');
    if (v < 0 || v > 200 || first.length === 0) return null;
    sampleRate = buf.readUInt32LE(v + 12);
  }
  if (!sampleRate) return null;
  const last = buf.lastIndexOf('OggS');
  if (last < 0 || last + 14 > buf.length) return null;
  const granule = buf.readBigUInt64LE(last + 6);
  if (granule === 0xffffffffffffffffn || granule < BigInt(preSkip)) return null;
  return Math.round((Number(granule - BigInt(preSkip)) * 1000) / sampleRate);
}

export function mp4Duration(buf: Buffer): number | null {
  const find = (start: number, end: number, type: string): [number, number] | null => {
    let p = start;
    while (p + 8 <= end) {
      let size = buf.readUInt32BE(p);
      if (size === 1) {
        if (p + 16 > end) return null;
        size = Number(buf.readBigUInt64BE(p + 8));
      }
      if (size < 8 || p + size > end) return null;
      if (buf.toString('latin1', p + 4, p + 8) === type) return [p + 8, p + size];
      p += size;
    }
    return null;
  };
  const moov = find(0, buf.length, 'moov');
  const mvhd = moov ? find(moov[0], moov[1], 'mvhd') : null;
  if (!mvhd) return null;
  const v = buf[mvhd[0]]!;
  if (v === 1 && mvhd[0] + 32 <= mvhd[1]) {
    return Math.round((Number(buf.readBigUInt64BE(mvhd[0] + 24)) * 1000) / buf.readUInt32BE(mvhd[0] + 20));
  }
  if (v === 0 && mvhd[0] + 20 <= mvhd[1]) {
    return Math.round((buf.readUInt32BE(mvhd[0] + 16) * 1000) / buf.readUInt32BE(mvhd[0] + 12));
  }
  return null;
}

/** Validates a short sound by its bytes (mp3 / ogg-opus-vorbis / m4a) and measures its duration. */
export function sniffAudio(buf: Buffer): AudioInfo | null {
  let info: Omit<AudioInfo, 'durationMs'> | null = null;
  let duration: number | null = null;
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'OggS') {
    info = { mime: 'audio/ogg', ext: 'ogg' };
    duration = oggDuration(buf);
  } else if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    info = { mime: 'audio/mp4', ext: 'm4a' };
    duration = mp4Duration(buf);
  } else if (buf.length >= 4 && (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0))) {
    info = { mime: 'audio/mpeg', ext: 'mp3' };
    duration = mp3Duration(buf);
  }
  if (!info || duration === null || !Number.isFinite(duration) || duration <= 0) return null;
  return { ...info, durationMs: duration };
}
