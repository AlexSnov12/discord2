import { inflateRawSync } from 'node:zlib';

export class ZipError extends Error {}

export interface ZipEntry {
  /** Name exactly as stored in the archive (validated: no traversal, no absolute path). */
  name: string;
  /** Last path segment. */
  base: string;
  /** Extracts the entry; never returns more than `maxBytes` (throws ZipError otherwise). */
  read(maxBytes: number): Buffer;
}

export interface ZipLimits {
  maxEntries: number;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/**
 * Minimal, defensive zip reader (stored + deflate only, no zip64, no encryption).
 * It only lists and extracts to memory — names are never used as disk paths — and bounds
 * every size so a hostile archive (zip bomb, overlapping/lying headers) cannot exhaust memory.
 */
export function openZip(buf: Buffer, limits: ZipLimits): ZipEntry[] {
  if (buf.length < 22) throw new ZipError('Not a valid zip file');
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('Not a valid zip file');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('Zip64 archives are not supported');
  }
  if (total > limits.maxEntries) throw new ZipError(`The archive has too many files (max ${limits.maxEntries})`);
  if (cdOffset + cdSize > eocd) throw new ZipError('Corrupt zip file');

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  for (let n = 0; n < total; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== CEN_SIG) throw new ZipError('Corrupt zip file');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > buf.length) throw new ZipError('Corrupt zip file');
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f\\]/.test(name) || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
      throw new ZipError('The archive contains an unsafe file name');
    }
    if (name.split('/').includes('..')) throw new ZipError('The archive contains an unsafe file name');
    if (name.endsWith('/')) continue; // directory
    if (flags & 1) throw new ZipError('Encrypted zip files are not supported');
    if (method !== 0 && method !== 8) throw new ZipError('Unsupported zip compression method');
    if (compSize === 0xffffffff || size === 0xffffffff) throw new ZipError('Zip64 archives are not supported');

    const base = name.split('/').pop() ?? name;
    entries.push({
      name,
      base,
      read(maxBytes: number): Buffer {
        if (size > maxBytes) throw new ZipError(`"${base}" is too large`);
        if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOC_SIG) {
          throw new ZipError('Corrupt zip file');
        }
        const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
        const end = start + compSize;
        if (end > buf.length || end > cdOffset) throw new ZipError('Corrupt zip file');
        const raw = buf.subarray(start, end);
        let out: Buffer;
        if (method === 0) {
          out = Buffer.from(raw);
        } else {
          try {
            out = inflateRawSync(raw, { maxOutputLength: maxBytes + 1 });
          } catch {
            throw new ZipError(`"${base}" is corrupt or too large`);
          }
        }
        if (out.length > maxBytes || out.length !== size) throw new ZipError(`"${base}" is corrupt or too large`);
        return out;
      },
    });
  }
  return entries;
}
