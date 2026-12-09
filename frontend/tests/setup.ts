import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach } from 'vitest';
import { cleanup } from '@testing-library/react';
import { LISTENING_PREFS_KEY, resetListeningPrefsCache } from '../src/utils/listeningPrefs.js';

afterEach(() => {
  cleanup();
});

// Listening prefs (per-person volumes, playlist volume) live in a module cache + localStorage.
beforeEach(() => {
  try {
    localStorage.removeItem(LISTENING_PREFS_KEY);
  } catch {
    /* no storage */
  }
  resetListeningPrefsCache();
});
