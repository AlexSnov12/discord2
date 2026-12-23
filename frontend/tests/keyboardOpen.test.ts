import { describe, expect, it } from 'vitest';
import { installKeyboardWatcher, KEYBOARD_OPEN_CLASS, keyboardLooksOpen } from '../src/utils/keyboardOpen.js';

/** Fake `visualViewport` whose size the test changes, firing `resize` like the browser. */
function fakeWindow(width: number, height: number, touch = true) {
  const listeners: Array<() => void> = [];
  const vv = { width, height, addEventListener: (_: string, cb: () => void) => listeners.push(cb) };
  const win = { visualViewport: vv, document, matchMedia: () => ({ matches: touch }) } as unknown as Window;
  const resize = (w: number, h: number) => {
    vv.width = w;
    vv.height = h;
    listeners.forEach((cb) => cb());
  };
  return { win, resize };
}

const isOpen = () => document.documentElement.classList.contains(KEYBOARD_OPEN_CLASS);

describe('keyboard watcher', () => {
  it('counts only a big shrink as the keyboard', () => {
    expect(keyboardLooksOpen(839, 527)).toBe(true);
    expect(keyboardLooksOpen(839, 780)).toBe(false);
  });

  it('marks <html> while the view is shrunk by the keyboard and clears it when it closes', () => {
    const { win, resize } = fakeWindow(412, 839);
    installKeyboardWatcher(win);
    expect(isOpen()).toBe(false);
    resize(412, 527);
    expect(isOpen()).toBe(true);
    resize(412, 839);
    expect(isOpen()).toBe(false);
  });

  it('measures again after a rotation instead of taking the shorter landscape view for a keyboard', () => {
    const { win, resize } = fakeWindow(412, 839);
    installKeyboardWatcher(win);
    resize(839, 380);
    expect(isOpen()).toBe(false);
    resize(839, 200);
    expect(isOpen()).toBe(true);
  });

  it('does nothing without a touch screen (a desktop window made shorter is not a keyboard)', () => {
    document.documentElement.classList.remove(KEYBOARD_OPEN_CLASS);
    const { win, resize } = fakeWindow(700, 839, false);
    installKeyboardWatcher(win);
    resize(700, 400);
    expect(isOpen()).toBe(false);
  });
});
