'use strict';

// main.js is in strict mode: assigning a module variable that was never declared throws a ReferenceError at run
// time (2.14.0 lost `let tray` and the tray icon was left without a menu, and closing the window failed). main.js
// cannot be loaded outside Electron, so this checks the declarations of the variables its functions assign.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');

test('main.js declares every module variable it assigns inside functions', () => {
  const declared = new Set();
  for (const m of source.matchAll(/^(?:let|const|var)\s+([A-Za-z_$][\w$]*)/gm)) declared.add(m[1]);
  for (const m of source.matchAll(/^(?:let|const|var)\s+\{([^}]*)\}/gm)) {
    for (const name of m[1].split(',')) declared.add(name.split(':').pop().trim());
  }
  for (const m of source.matchAll(/^function\s+([A-Za-z_$][\w$]*)/gm)) declared.add(m[1]);
  // Bare assignments at the start of an indented line: `  tray = new Tray(…)`.
  const assigned = new Set();
  for (const m of source.matchAll(/^\s+([A-Za-z_$][\w$]*)\s*=(?!=)/gm)) assigned.add(m[1]);
  const locals = new Set();
  for (const m of source.matchAll(/\b(?:let|const|var)\s+([A-Za-z_$][\w$]*)/g)) locals.add(m[1]);
  const missing = [...assigned].filter((name) => !declared.has(name) && !locals.has(name));
  assert.deepEqual(missing, [], `assigned but never declared: ${missing.join(', ')}`);
});

test('the tray variable is declared at module level', () => {
  assert.match(source, /^let tray = null;$/m);
});
