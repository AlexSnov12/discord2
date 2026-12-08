'use strict';

/**
 * Visible name of the desktop shell. Internally the app is still «Discord 2» (`discord2`
 * binary, appId, userData path); users see «Yo y los X», where X is set by the server's admin.
 * Before connecting we only know the fixed name «Yo y los…»; once the web UI loads, its
 * `document.title` («Yo y los X — Voz, streaming y co-watching») drives the window title,
 * the tray tooltip and the updater dialogs.
 */
const FALLBACK_APP_NAME = 'Yo y los…';
const MAX_NAME = 80;

/** «Yo y los Panas — Voz, …» → «Yo y los Panas». Falls back to the fixed name. */
function appNameFromTitle(title) {
  if (typeof title !== 'string') return FALLBACK_APP_NAME;
  const name = title.split(' — ')[0].trim();
  if (!name) return FALLBACK_APP_NAME;
  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name;
}

module.exports = { FALLBACK_APP_NAME, appNameFromTitle };
