/**
 * Main-window side of the overlay: publishes small snapshots ("topics") and one-off events to
 * the overlay page through the shell relay. Widgets read them by topic name, so a new widget
 * only needs a new `publishOverlayTopic()` call somewhere in the app — no shell change.
 *
 * Cheap when the overlay is off: nothing is sent unless the shell reports it running.
 */
import {
  MSG_EVENT,
  MSG_FEED,
  MSG_HELLO,
  getOverlayHostStatus,
  type OverlayHostApi,
  type OverlayMessage,
} from './protocol.js';

/**
 * At most one update per topic every this many ms (the last value always arrives). Speaking
 * indicators can flip many times a second; each update repaints a window over the game.
 */
export const OVERLAY_TOPIC_MIN_INTERVAL_MS = 250;

const snapshots = new Map<string, { json: string; data: unknown }>();
const lastSentAt = new Map<string, number>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
let host: OverlayHostApi | null = null;
let running = false;
let installed = false;

function post(message: OverlayMessage) {
  if (!host || !running) return;
  try {
    host.post(message);
  } catch {
    // shell gone: ignore
  }
}

function resendAll() {
  for (const [topic, snap] of snapshots) post({ type: MSG_FEED, topic, data: snap.data });
}

/** Wires the feed to the shell once (no-op in a browser or with an outdated shell). */
export function installOverlayFeed(win?: unknown): void {
  if (installed) return;
  const status = getOverlayHostStatus(win);
  if (status.kind !== 'ok') return;
  installed = true;
  host = status.api;
  const apply = (state: { running?: boolean } | null | undefined) => {
    const wasRunning = running;
    running = Boolean(state?.running);
    if (running && !wasRunning) resendAll();
  };
  host.onState(apply);
  host.onMessage((msg) => {
    if (msg && msg.type === MSG_HELLO) {
      running = true;
      resendAll();
    }
  });
  void host.getState().then(apply, () => undefined);
}

/**
 * Latest value of a topic (`null` clears it). Identical consecutive values are not resent, so
 * callers may publish on every render.
 */
export function publishOverlayTopic(topic: string, data: unknown): void {
  let json: string;
  try {
    json = JSON.stringify(data ?? null);
  } catch {
    return;
  }
  const prev = snapshots.get(topic);
  if (prev && prev.json === json) return;
  const copy = JSON.parse(json) as unknown;
  snapshots.set(topic, { json, data: copy });
  if (!host || !running) return;
  if (pendingTimers.has(topic)) return; // the trailing send will carry the newest value
  const wait = (lastSentAt.get(topic) ?? -Infinity) + OVERLAY_TOPIC_MIN_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    sendTopic(topic);
    return;
  }
  pendingTimers.set(
    topic,
    setTimeout(() => {
      pendingTimers.delete(topic);
      sendTopic(topic);
    }, wait),
  );
}

function sendTopic(topic: string) {
  const snap = snapshots.get(topic);
  if (!snap) return;
  lastSentAt.set(topic, Date.now());
  post({ type: MSG_FEED, topic, data: snap.data });
}

/** One-off event for the overlay (not replayed after a reload). */
export function emitOverlayEvent(topic: string, data: unknown): void {
  post({ type: MSG_EVENT, topic, data: data ?? null });
}

/** Test helper. */
export function resetOverlayFeedForTests(): void {
  snapshots.clear();
  lastSentAt.clear();
  for (const t of pendingTimers.values()) clearTimeout(t);
  pendingTimers.clear();
  host = null;
  running = false;
  installed = false;
}
