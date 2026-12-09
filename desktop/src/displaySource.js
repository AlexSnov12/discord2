'use strict';

/**
 * Browser-mode screen share fallback (`setDisplayMediaRequestHandler`, used only when the native
 * engine is unavailable). Nothing is ever shared without an explicit choice: before 2.6.0 the
 * first source (usually the whole primary screen) went out without asking.
 */

/** Sources offered in the dialog (screens first); the dialog cannot hold a long list. */
const MAX_CHOICES = 10;

function labelFor(source, index) {
  const name = String((source && source.name) || '').trim();
  const isScreen = String((source && source.id) || '').startsWith('screen:');
  if (isScreen) return name ? `Pantalla: ${name}` : `Pantalla ${index + 1}`;
  return name ? `Ventana: ${name.length > 60 ? `${name.slice(0, 57)}…` : name}` : 'Ventana sin título';
}

/** Orders screens first and caps the list. Pure. */
function choicesFrom(sources) {
  const list = Array.isArray(sources) ? sources.filter((s) => s && s.id) : [];
  const screens = list.filter((s) => String(s.id).startsWith('screen:'));
  const windows = list.filter((s) => !String(s.id).startsWith('screen:'));
  return [...screens, ...windows].slice(0, MAX_CHOICES);
}

/**
 * Resolves the source to share, or `null` to cancel.
 * - `systemPicked`: the OS already made the user choose (Linux Wayland portal: getSources then
 *   returns just the picked source). Only then is a single source taken as the choice.
 * - Otherwise `ask(labels)` must resolve the index the user clicked; anything else cancels.
 */
async function chooseDisplaySource({ sources, systemPicked = false, ask }) {
  const choices = choicesFrom(sources);
  if (choices.length === 0) return null;
  if (systemPicked && choices.length === 1) return choices[0];
  if (typeof ask !== 'function') return null;
  let index;
  try {
    index = await ask(choices.map(labelFor));
  } catch {
    return null;
  }
  return Number.isInteger(index) && index >= 0 && index < choices.length ? choices[index] : null;
}

module.exports = { chooseDisplaySource, choicesFrom, labelFor, MAX_CHOICES };
