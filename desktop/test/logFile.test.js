'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRotatingLog } = require('../src/logFile');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'd2-log-'));
}

test('appends timestamped lines and creates the directory lazily', () => {
  const base = path.join(tempDir(), 'logs');
  let resolved = 0;
  const log = createRotatingLog({
    dir: () => {
      resolved++;
      return base;
    },
    now: () => new Date('2026-12-09T00:00:00.000Z'),
  });
  assert.equal(resolved, 0);
  log('[discord2-native-client] hello\n');
  log('second');
  assert.equal(resolved, 1);
  const text = fs.readFileSync(path.join(base, 'native-client.log'), 'utf8');
  assert.equal(
    text,
    '2026-12-09T00:00:00.000Z [discord2-native-client] hello\n2026-12-09T00:00:00.000Z second\n',
  );
  assert.equal(log.filePath(), path.join(base, 'native-client.log'));
});

test('rotates to .1 when the file would exceed the size limit', () => {
  const base = tempDir();
  const log = createRotatingLog({ dir: base, maxBytes: 100 });
  for (let i = 0; i < 10; i++) log(`line ${i} ${'x'.repeat(20)}`);
  const current = fs.readFileSync(path.join(base, 'native-client.log'), 'utf8');
  const old = fs.readFileSync(path.join(base, 'native-client.log.1'), 'utf8');
  assert.ok(Buffer.byteLength(current) <= 100);
  assert.ok(current.includes('line 9'));
  assert.ok(old.length > 0);
});

test('never throws when the directory cannot be created', () => {
  const log = createRotatingLog({
    dir: '/nonexistent',
    fs: {
      mkdirSync: () => {
        throw new Error('EACCES');
      },
    },
  });
  assert.doesNotThrow(() => log('x'));
  assert.doesNotThrow(() => log('y'));
});
