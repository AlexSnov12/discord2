'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { collectCaptureThumbnails, parseWindowId } = require('../src/captureThumbnails');

test('parseWindowId extracts decimal HWND from Electron window source ids', () => {
  assert.equal(parseWindowId('window:66884:0'), 'window:66884');
  assert.equal(parseWindowId('window:4242'), 'window:4242');
  assert.equal(parseWindowId('screen:0:0'), null);
  assert.equal(parseWindowId(''), null);
});

test('collectCaptureThumbnails maps screens and windows and skips empty thumbnails', async () => {
  const fakeCapturer = {
    async getSources() {
      return [
        {
          id: 'screen:0:0',
          name: 'Entire screen',
          display_id: '2528732444',
          thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('jpg1') },
        },
        {
          id: 'screen:1:0',
          name: 'Screen 2',
          display_id: '2528732445',
          thumbnail: { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,abc' },
        },
        {
          id: 'window:66884:0',
          name: 'YouTube - Brave',
          display_id: '',
          thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from('jpg2') },
        },
        {
          id: 'window:999:0',
          name: 'Minimized',
          display_id: '',
          thumbnail: { isEmpty: () => true, toJPEG: () => Buffer.from('ignored') },
        },
      ];
    },
  };

  const out = await collectCaptureThumbnails({ desktopCapturer: fakeCapturer });
  assert.deepEqual(out, [
    {
      id: 'screen:0:0',
      windowId: null,
      displayIndex: 0,
      name: 'Entire screen',
      displayId: '2528732444',
      thumbnailDataUrl: `data:image/jpeg;base64,${Buffer.from('jpg1').toString('base64')}`,
    },
    {
      id: 'screen:1:0',
      windowId: null,
      displayIndex: 1,
      name: 'Screen 2',
      displayId: '2528732445',
      thumbnailDataUrl: 'data:image/png;base64,abc',
    },
    {
      id: 'window:66884:0',
      windowId: 'window:66884',
      displayIndex: null,
      name: 'YouTube - Brave',
      displayId: '',
      thumbnailDataUrl: `data:image/jpeg;base64,${Buffer.from('jpg2').toString('base64')}`,
    },
    {
      id: 'window:999:0',
      windowId: 'window:999',
      displayIndex: null,
      name: 'Minimized',
      displayId: '',
      thumbnailDataUrl: '',
    },
  ]);
});

test('collectCaptureThumbnails returns [] when desktopCapturer fails', async () => {
  const out = await collectCaptureThumbnails({
    desktopCapturer: {
      async getSources() {
        throw new Error('denied');
      },
    },
  });
  assert.deepEqual(out, []);
});
