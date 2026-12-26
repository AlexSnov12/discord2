import { mp3Duration, mp4Duration, oggDuration } from './stickerMedia.js';

/**
 * Validation of the «Llamar a todos» sound the admin uploads. The type comes from the file's own
 * bytes, never from its name or the Content-Type the browser sends: MP3, WAV, OGG (Vorbis/Opus),
 * M4A/MP4 audio, raw AAC (ADTS), FLAC and WebM. These are the formats that Chromium (web, Electron)
 * and the Android WebView play; Safari does not play OGG/WebM.
 */

export type RingAudioExt = 'mp3' | 'wav' | 'ogg' | 'm4a' | 'aac' | 'flac' | 'webm';

export interface RingAudioInfo {
  ext: RingAudioExt;
  mime: string;
  /** Duration measured from the bytes; null when only ffprobe can tell (WebM). */
  durationMs: number | null;
}

export const RING_AUDIO_MIME: Record<RingAudioExt, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

const ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function id3Size(buf: Buffer): number {
  if (buf.length >= 10 && buf.toString('latin1', 0, 3) === 'ID3') {
    return 10 + (((buf[6]! & 0x7f) << 21) | ((buf[7]! & 0x7f) << 14) | ((buf[8]! & 0x7f) << 7) | (buf[9]! & 0x7f));
  }
  return 0;
}

/** ADTS sync word with layer 00 (MP3 frames never use layer 00). */
function isAdts(buf: Buffer, pos: number): boolean {
  return pos + 7 <= buf.length && buf[pos] === 0xff && (buf[pos + 1]! & 0xf6) === 0xf0;
}

/** Counts the ADTS frames (1024 samples per raw block); null when the stream is broken. */
function adtsDuration(buf: Buffer, start: number): number | null {
  let pos = start;
  let samples = 0;
  let rate = 0;
  while (pos + 7 <= buf.length) {
    if (!isAdts(buf, pos)) break;
    const rateIdx = (buf[pos + 2]! >> 2) & 0x0f;
    const r = ADTS_RATES[rateIdx];
    if (!r) return null;
    rate = r;
    const frameLen = ((buf[pos + 3]! & 0x03) << 11) | (buf[pos + 4]! << 3) | (buf[pos + 5]! >> 5);
    if (frameLen < 7) return null;
    samples += 1024 * ((buf[pos + 6]! & 0x03) + 1);
    pos += frameLen;
  }
  if (!rate || samples === 0) return null;
  return Math.round((samples * 1000) / rate);
}

/** WAV: byte rate from `fmt ` and length of `data`. */
function wavDuration(buf: Buffer): number | null {
  let pos = 12;
  let byteRate = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 16 <= buf.length) byteRate = buf.readUInt32LE(pos + 16);
    if (id === 'data') {
      if (!byteRate) return null;
      const bytes = Math.min(size, buf.length - pos - 8);
      return Math.round((bytes * 1000) / byteRate);
    }
    pos += 8 + size + (size & 1);
  }
  return null;
}

/** FLAC: sample rate and total samples from STREAMINFO, which must be the first block. */
function flacDuration(buf: Buffer): number | null {
  if (buf.length < 26 || (buf[4]! & 0x7f) !== 0) return null;
  const rate = (buf[18]! << 12) | (buf[19]! << 4) | (buf[20]! >> 4);
  const total = (buf[21]! & 0x0f) * 2 ** 32 + buf.readUInt32BE(22);
  if (!rate || !total) return null;
  return Math.round((total * 1000) / rate);
}

/** An MP4 whose `moov` has a sound track (handler `soun`): a video-only file is refused. */
function mp4HasSound(buf: Buffer): boolean {
  for (let i = buf.indexOf('hdlr'); i >= 0; i = buf.indexOf('hdlr', i + 4)) {
    if (buf.toString('latin1', i + 12, i + 16) === 'soun') return true;
  }
  return false;
}

/**
 * Recognises an audio file by its bytes and measures its duration. Null when it is not one of the
 * accepted formats, or when its duration cannot be read from a format that should carry it.
 */
export function sniffRingAudio(buf: Buffer): RingAudioInfo | null {
  const make = (ext: RingAudioExt, durationMs: number | null): RingAudioInfo | null => {
    if (durationMs !== null && (!Number.isFinite(durationMs) || durationMs <= 0)) return null;
    if (durationMs === null && ext !== 'webm') return null;
    return { ext, mime: RING_AUDIO_MIME[ext], durationMs };
  };
  if (buf.length < 12) return null;
  const head4 = buf.toString('latin1', 0, 4);
  if (head4 === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return make('wav', wavDuration(buf));
  if (head4 === 'OggS') return make('ogg', oggDuration(buf));
  if (head4 === 'fLaC') return make('flac', flacDuration(buf));
  if (buf.toString('latin1', 4, 8) === 'ftyp') return mp4HasSound(buf) ? make('m4a', mp4Duration(buf)) : null;
  if (buf.readUInt32BE(0) === 0x1a45dfa3) {
    // EBML: only the WebM flavour (browsers do not promise to play other Matroska files).
    return buf.subarray(0, 64).includes('webm') ? make('webm', null) : null;
  }
  const start = id3Size(buf);
  if (isAdts(buf, start)) return make('aac', adtsDuration(buf, start));
  if (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)) {
    return make('mp3', mp3Duration(buf));
  }
  return null;
}
