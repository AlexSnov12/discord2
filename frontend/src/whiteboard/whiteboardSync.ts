/**
 * Pure sync helpers for the Pizarrón (no Excalidraw import, so they are cheap to test).
 *
 * The server keeps the authoritative copy of every element and merges with the same rule
 * Excalidraw uses between peers: higher `version` wins, ties go to the lower `versionNonce`.
 * The client mirrors that rule when applying remote elements and only sends elements whose
 * version it has not already sent or received.
 */

export interface SyncElement {
  id: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  type?: string;
  fileId?: string | null;
  [key: string]: unknown;
}

/** True when `incoming` should replace `current`. Must match backend/src/whiteboard.ts. */
export function incomingWins(current: SyncElement | undefined, incoming: SyncElement): boolean {
  if (!current) return true;
  if (incoming.version !== current.version) return incoming.version > current.version;
  return incoming.versionNonce < current.versionNonce;
}

/**
 * Applies remote elements onto the local scene. Keeps local order, appends new ones and
 * leaves alone the element being edited right now (text being typed, shape being dragged)
 * so a remote echo never yanks it from under the user's cursor.
 */
export function mergeRemote<T extends SyncElement>(local: readonly T[], remote: readonly T[], editingId?: string | null): T[] {
  const incoming = new Map<string, T>();
  for (const el of remote) {
    const prev = incoming.get(el.id);
    if (!prev || incomingWins(prev, el)) incoming.set(el.id, el);
  }
  const out: T[] = [];
  for (const el of local) {
    const next = incoming.get(el.id);
    if (next) {
      incoming.delete(el.id);
      out.push(el.id !== editingId && incomingWins(el, next) ? next : el);
    } else {
      out.push(el);
    }
  }
  for (const el of incoming.values()) out.push(el);
  return sortByIndex(out);
}

/** Excalidraw 0.18 orders elements by their fractional `index`; keep that order (stable). */
export function sortByIndex<T extends SyncElement>(elements: T[]): T[] {
  const indexed = elements.every((el) => typeof el.index === 'string');
  if (!indexed) return elements;
  return elements
    .map((el, i) => ({ el, i }))
    .sort((a, b) => {
      const ai = a.el.index as string;
      const bi = b.el.index as string;
      return ai < bi ? -1 : ai > bi ? 1 : a.i - b.i;
    })
    .map(({ el }) => el);
}

/** Remembers the version of every element already known to the server. */
export class VersionTracker {
  private readonly known = new Map<string, number>();

  /** Records elements that came from (or were accepted by) the server. */
  markKnown(elements: readonly SyncElement[]): void {
    for (const el of elements) {
      const prev = this.known.get(el.id);
      if (prev === undefined || el.version >= prev) this.known.set(el.id, el.version);
    }
  }

  /** Local elements the server has not seen at this version yet. */
  changes<T extends SyncElement>(elements: readonly T[]): T[] {
    return elements.filter((el) => {
      const prev = this.known.get(el.id);
      return prev === undefined ? !el.isDeleted : el.version > prev;
    });
  }

  reset(): void {
    this.known.clear();
  }
}

/**
 * Splits elements into batches that fit one WebSocket frame: at most `maxCount` items and
 * about `maxBytes` of JSON each. A single element bigger than `maxBytes` gets its own batch
 * (the server refuses it and reports the id).
 */
export function batchBySize<T>(items: readonly T[], maxBytes: number, maxCount: number): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length;
    if (current.length > 0 && (bytes + size > maxBytes || current.length >= maxCount)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** File ids used by live image elements. */
export function imageFileIds(elements: readonly SyncElement[]): string[] {
  const ids = new Set<string>();
  for (const el of elements) {
    if (!el.isDeleted && el.type === 'image' && typeof el.fileId === 'string') ids.add(el.fileId);
  }
  return [...ids];
}

/** Calls `fn` at most once every `ms`, always delivering the latest arguments (trailing). */
export function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: A | null = null;
  const run = () => {
    timer = null;
    last = Date.now();
    const args = pending;
    pending = null;
    if (args) fn(...args);
  };
  const throttled = (...args: A) => {
    pending = args;
    if (timer) return;
    const wait = ms - (Date.now() - last);
    if (wait <= 0) run();
    else timer = setTimeout(run, wait);
  };
  throttled.flush = () => {
    if (timer) clearTimeout(timer);
    if (pending) run();
  };
  throttled.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    pending = null;
  };
  return throttled;
}

/** Converts a `data:` URL to raw bytes + type for the upload. */
export function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  const [, mime, b64, payload] = match;
  if (!b64) return new Blob([decodeURIComponent(payload!)], { type: mime });
  const bin = atob(payload!);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(bin)}`;
}

/** Stable colour per user id for the live cursors. */
export function cursorColor(userId: number): { background: string; stroke: string } {
  const hue = (userId * 137.508) % 360;
  return { background: `hsl(${hue} 80% 55%)`, stroke: `hsl(${hue} 80% 35%)` };
}
