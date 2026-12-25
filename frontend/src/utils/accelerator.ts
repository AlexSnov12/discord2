import type { KeyboardEvent } from 'react';

/**
 * Electron accelerator from a key press (`null` while only modifiers are held, or for a key the desktop app would
 * refuse: a global shortcut needs Ctrl, Alt or Super, or a function key; Shift alone would take a capital letter
 * from every app — desktop/src/overlayPolicy.js).
 */
export function acceleratorFromKey(e: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): string | null {
  let key: string | null = null;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) key = e.key;
  else if (e.code === 'Backquote') key = '`';
  else if (e.code === 'Space') key = 'Space';
  if (!key) return null;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[];
  if (!mods.some((m) => m !== 'Shift') && !/^F\d+$/.test(key)) return null;
  return [...mods, key].join('+');
}
