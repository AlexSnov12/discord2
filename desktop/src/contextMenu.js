'use strict';

/**
 * Right-click menu of the main window (Electron has none of its own). Pure: builds the template
 * from the `context-menu` event's `params` and calls back into `actions`, so it is unit-tested
 * with `node --test`. The page's own menus (messages, users…) call `preventDefault()` on
 * `contextmenu`, and then Electron does not fire the event: the two never overlap.
 *
 *  - Text boxes: spellchecker suggestions on the underlined word (+ «Añadir al diccionario»),
 *    Deshacer / Rehacer, Cortar / Copiar / Pegar / Seleccionar todo.
 *  - Selected text anywhere: Copiar.
 *  - Links: Abrir enlace (in the system browser, only http/https/mailto) and Copiar enlace.
 *  - Images: Copiar imagen and Guardar imagen como…
 */

/** Spellchecker languages wanted, in order; only those Chromium offers are used. */
const SPELLCHECK_LANGUAGES = Object.freeze(['es', 'es-ES', 'en-US']);
/** At most this many suggestions (Chromium usually offers 3-5). */
const MAX_SUGGESTIONS = 5;
const SAVEABLE_IMAGE = /^(https:|blob:|data:image\/)/i;

/** Languages from `SPELLCHECK_LANGUAGES` that the session offers (`availableSpellCheckerLanguages`). */
function pickSpellcheckLanguages(available) {
  const offered = Array.isArray(available) ? available : [];
  const picked = [];
  for (const lang of SPELLCHECK_LANGUAGES) {
    if (offered.includes(lang) && !picked.some((p) => p.split('-')[0] === lang.split('-')[0])) picked.push(lang);
  }
  return picked;
}

/**
 * Menu template (Electron `MenuItemConstructorOptions[]`) for `params`, or [] if there is nothing
 * to offer (then no menu is shown). `actions`: { replaceMisspelling(word), addToDictionary(word),
 * openLink(url), copyLink(url), copyImage(x, y), saveImage(url) }; `isSafeExternalUrl(url)`.
 */
function contextMenuTemplate(params, { actions, isSafeExternalUrl }) {
  const p = params || {};
  const flags = p.editFlags || {};
  const groups = [];

  if (p.isEditable && p.misspelledWord) {
    const suggestions = (Array.isArray(p.dictionarySuggestions) ? p.dictionarySuggestions : []).slice(0, MAX_SUGGESTIONS);
    const items = suggestions.map((word) => ({ label: word, click: () => actions.replaceMisspelling(word) }));
    if (items.length === 0) items.push({ label: 'Sin sugerencias', enabled: false });
    items.push({ label: 'Añadir al diccionario', click: () => actions.addToDictionary(p.misspelledWord) });
    groups.push(items);
  }

  const link = typeof p.linkURL === 'string' ? p.linkURL : '';
  if (link) {
    const items = [];
    if (isSafeExternalUrl(link)) items.push({ label: 'Abrir enlace', click: () => actions.openLink(link) });
    items.push({ label: 'Copiar enlace', click: () => actions.copyLink(link) });
    groups.push(items);
  }

  if (p.mediaType === 'image' && p.hasImageContents !== false) {
    const items = [{ label: 'Copiar imagen', click: () => actions.copyImage(p.x, p.y) }];
    if (typeof p.srcURL === 'string' && SAVEABLE_IMAGE.test(p.srcURL)) {
      items.push({ label: 'Guardar imagen como…', click: () => actions.saveImage(p.srcURL) });
    }
    groups.push(items);
  }

  if (p.isEditable) {
    groups.push([
      { label: 'Deshacer', role: 'undo', enabled: flags.canUndo !== false },
      { label: 'Rehacer', role: 'redo', enabled: flags.canRedo !== false },
    ]);
    groups.push([
      { label: 'Cortar', role: 'cut', enabled: flags.canCut !== false },
      { label: 'Copiar', role: 'copy', enabled: flags.canCopy !== false },
      { label: 'Pegar', role: 'paste', enabled: flags.canPaste !== false },
      { label: 'Seleccionar todo', role: 'selectAll', enabled: flags.canSelectAll !== false },
    ]);
  } else if (typeof p.selectionText === 'string' && p.selectionText.trim()) {
    groups.push([{ label: 'Copiar', role: 'copy' }]);
  }

  const template = [];
  for (const group of groups) {
    if (template.length) template.push({ type: 'separator' });
    template.push(...group);
  }
  return template;
}

module.exports = { contextMenuTemplate, pickSpellcheckLanguages, SPELLCHECK_LANGUAGES, MAX_SUGGESTIONS };
