'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { steamDeckModel, readDeviceInfo } = require('../src/deviceInfo');

function fakeDmi(files) {
  return (file) => {
    const name = file.split('/').pop();
    if (!(name in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return files[name];
  };
}

test('recognises both Steam Deck models from the DMI strings', () => {
  assert.equal(steamDeckModel('Valve\n', 'Jupiter\n'), 'lcd');
  assert.equal(steamDeckModel('Valve', 'Galileo'), 'oled');
  assert.equal(steamDeckModel('valve', 'JUPITER'), 'lcd');
});

test('anything else is not a Steam Deck', () => {
  assert.equal(steamDeckModel('Valve', 'Index'), null);
  assert.equal(steamDeckModel('ASUSTeK COMPUTER INC.', 'ROG Ally RC71L'), null);
  assert.equal(steamDeckModel('LENOVO', 'Jupiter'), null);
  assert.equal(steamDeckModel(undefined, 'Jupiter'), null);
  assert.equal(steamDeckModel('', ''), null);
});

test('reads /sys/class/dmi/id on Linux', () => {
  const info = readDeviceInfo({
    platform: 'linux',
    readFile: fakeDmi({ sys_vendor: 'Valve\n', product_name: 'Galileo\n' }),
  });
  assert.deepEqual({ ...info }, { platform: 'linux', vendor: 'Valve', product: 'Galileo', steamDeck: 'oled' });
});

test('unreadable DMI (sandbox, VM) or other platforms give empty strings', () => {
  const linux = readDeviceInfo({ platform: 'linux', readFile: fakeDmi({}) });
  assert.deepEqual({ ...linux }, { platform: 'linux', vendor: '', product: '', steamDeck: null });
  let read = false;
  const win = readDeviceInfo({
    platform: 'win32',
    readFile: () => {
      read = true;
      return 'Valve';
    },
  });
  assert.equal(read, false, 'never touches /sys outside Linux');
  assert.equal(win.steamDeck, null);
});
