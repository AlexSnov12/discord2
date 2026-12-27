'use strict';

/**
 * Diagnostic events of the desktop shell (updater…) for the server's logs. Main has no session, so it hands
 * them to the page, which sends them with its own (frontend/src/utils/diagLog.ts).
 *
 * Until the page asks for them (`drain`, when it subscribes) they wait here, at most `max`: an update found at
 * start-up happens before the page is up. After that they go live. A page that starts loading again
 * (`pageLoading`) stops the live delivery until it asks again, so nothing is sent to a page not listening.
 */
function createDiagEvents({ send, max = 50, now = () => Date.now() }) {
  let pending = [];
  let listening = false;

  function report(area, ev, fields, level = 'info') {
    const event = { t: now(), area: String(area), ev: String(ev), lvl: String(level) };
    if (fields && typeof fields === 'object') event.d = fields;
    if (listening) {
      try {
        send(event);
        return;
      } catch {
        // falls back to waiting
      }
    }
    pending.push(event);
    if (pending.length > max) pending = pending.slice(-max);
  }

  /** The page subscribed: what was waiting, and from now on live delivery. */
  function drain() {
    listening = true;
    const out = pending;
    pending = [];
    return out;
  }

  function pageLoading() {
    listening = false;
  }

  return {
    report,
    drain,
    pageLoading,
    get size() {
      return pending.length;
    },
  };
}

/**
 * Fields of `native_exit` from the sidecar's exit: code, signal, seconds alive and whether it restarts. Windows
 * crash codes (NTSTATUS, e.g. 3221225477) also go as hex (`0xC0000005` = access violation), which is how they
 * are looked up.
 */
function nativeExitFields({ code, signal, uptimeMs, restarts, willRestart } = {}) {
  const fields = {
    code: typeof code === 'number' ? code : null,
    signal: typeof signal === 'string' ? signal : null,
    uptimeS: typeof uptimeMs === 'number' ? Math.round(uptimeMs / 1000) : null,
    restarts: typeof restarts === 'number' ? restarts : 0,
    restart: Boolean(willRestart),
  };
  if (typeof code === 'number' && (code < 0 || code > 0xffff)) {
    fields.codeHex = `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
  }
  return fields;
}

module.exports = { createDiagEvents, nativeExitFields };
