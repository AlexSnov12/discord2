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

module.exports = { createDiagEvents };
