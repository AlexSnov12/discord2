'use strict';

/**
 * Small shell helpers for the call and the chat, without Electron imports (unit-tested with
 * `node --test`; main.js passes the real modules):
 *  - `createMentionBadge`: unread messages on the taskbar / dock icon.
 *  - `VoiceHotkeys`: global mute / deafen shortcuts, registered only while the page is in a call.
 *  - `createKeepAwake`: keeps the display on while the page shows a stream or the cinema.
 */

const { normalizeAccelerator } = require('./overlayPolicy');

/** Largest number shown on the badge (Linux launchers and macOS draw it as given). */
const MAX_BADGE = 99;

function clampBadge(count) {
  const n = Number(count);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_BADGE, Math.floor(n)) : 0;
}

/**
 * Taskbar badge. Linux (Unity launcher API: KDE, Dash to Dock…) and macOS: `app.setBadgeCount`.
 * Windows has no count: an overlay dot on the taskbar button (`dotIcon`) plus a flash when a new
 * mention arrives with the window in the background.
 */
function createMentionBadge({ app, platform, getWindow, dotIcon }) {
  let shown = 0;
  return {
    set(count) {
      const next = clampBadge(count);
      if (next === shown) return shown;
      const grew = next > shown;
      shown = next;
      const win = getWindow();
      if (platform === 'win32') {
        if (win && !win.isDestroyed()) {
          win.setOverlayIcon(next > 0 ? dotIcon() : null, next > 0 ? `${next} mensajes sin leer` : '');
        }
      } else if (typeof app.setBadgeCount === 'function') {
        try {
          app.setBadgeCount(next);
        } catch {
          // Linux without a launcher that supports it: nothing to show.
        }
      }
      if (grew && win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
      return shown;
    },
    get count() {
      return shown;
    },
  };
}

/**
 * A 16 × 16 red dot (BGRA bitmap) for the Windows taskbar overlay, built in code so the shell
 * needs no extra image file.
 */
function redDotBitmap(size = 16) {
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const r = size / 2 - 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const alpha = Math.max(0, Math.min(1, r - d + 0.5));
      const i = (y * size + x) * 4;
      buf[i] = Math.round(0x3b * alpha); // B (premultiplied)
      buf[i + 1] = Math.round(0x3b * alpha); // G
      buf[i + 2] = Math.round(0xe0 * alpha); // R
      buf[i + 3] = Math.round(255 * alpha);
    }
  }
  return buf;
}

const VOICE_HOTKEY_NAMES = Object.freeze(['mute', 'deafen']);

/**
 * Global shortcuts for the call. The page sets them when it joins a call and clears them when it
 * leaves, so outside a call they never take keys from other apps. Push-to-talk is not here:
 * `globalShortcut` cannot tell when a key is released.
 */
class VoiceHotkeys {
  constructor({ globalShortcut, onHotkey }) {
    this.globalShortcut = globalShortcut;
    this.onHotkey = onHotkey;
    this.registered = [];
    /** The page sets them (even empty) on joining a call and null on leaving: so main knows. */
    this.inCall = false;
  }

  /** `{ mute, deafen }` accelerators (empty = none) or null. Returns whether each one is active. */
  set(hotkeys) {
    this.clear();
    this.inCall = Boolean(hotkeys && typeof hotkeys === 'object');
    const result = { mute: false, deafen: false };
    if (!hotkeys || typeof hotkeys !== 'object') return result;
    const seen = new Set();
    for (const name of VOICE_HOTKEY_NAMES) {
      const accel = normalizeAccelerator(hotkeys[name]);
      if (!accel || seen.has(accel)) continue;
      let ok = false;
      try {
        ok = this.globalShortcut.register(accel, () => this.onHotkey(name));
      } catch {
        ok = false;
      }
      if (ok) {
        seen.add(accel);
        this.registered.push(accel);
        result[name] = true;
      }
    }
    return result;
  }

  clear() {
    this.inCall = false;
    for (const accel of this.registered) {
      try {
        this.globalShortcut.unregister(accel);
      } catch {
        // already gone (e.g. on quit)
      }
    }
    this.registered = [];
  }
}

/**
 * Display kept on while the page watches a stream or the cinema (R8). Chromium only does it for
 * video with its own audio, and LiveKit's screen shares are muted video (the audio is another
 * track), so the monitor went to sleep mid-stream. `set(true|false)` is idempotent.
 */
function createKeepAwake({ powerSaveBlocker, log = () => undefined }) {
  let id = null;
  return {
    set(on) {
      if (on === true && id === null) {
        id = powerSaveBlocker.start('prevent-display-sleep');
        log('[desktop] display kept on (stream / cinema on screen)');
      } else if (on !== true && id !== null) {
        if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
        id = null;
      }
      return id !== null;
    },
    get active() {
      return id !== null;
    },
  };
}

module.exports = { createMentionBadge, createKeepAwake, redDotBitmap, VoiceHotkeys, clampBadge, MAX_BADGE };
