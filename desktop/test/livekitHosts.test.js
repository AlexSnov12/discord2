'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { announcedLivekitUrl, createLivekitHosts } = require('../src/livekitHosts');

const SERVER = 'https://concord.example.com';

test('asks the server for its LiveKit address once and keeps a good answer', async () => {
  const asked = [];
  const hostsFor = createLivekitHosts({
    fetchJson: async (url) => (asked.push(url), { name: 'Concord', livekitUrl: 'wss://yo.example.com:18178/livekit' }),
  });
  assert.deepEqual([...(await hostsFor(SERVER))].sort(), ['concord.example.com', 'yo.example.com']);
  await hostsFor(SERVER);
  assert.deepEqual(asked, [`${SERVER}/api/server`]);
  assert.deepEqual([...(await hostsFor(null))], []);
});

test('without an answer (or from an older server) only the server host, and it asks again next time', async () => {
  let calls = 0;
  const hostsFor = createLivekitHosts({
    fetchJson: async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return { name: 'Concord', publicOrigin: null };
    },
  });
  assert.deepEqual([...(await hostsFor(SERVER))], ['concord.example.com']);
  assert.deepEqual([...(await hostsFor(SERVER))], ['concord.example.com']);
  assert.equal(calls, 2);
});

test('gives up on a server that does not answer in time', async () => {
  const hostsFor = createLivekitHosts({
    timeoutMs: 20,
    fetchJson: (_url, { signal }) =>
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  assert.deepEqual([...(await hostsFor(SERVER))], ['concord.example.com']);
});

test('only ws(s) URLs count as an announced LiveKit', () => {
  assert.equal(announcedLivekitUrl({ livekitUrl: 'wss://a.example/livekit' }), 'wss://a.example/livekit');
  assert.equal(announcedLivekitUrl({ livekitUrl: 'https://a.example' }), null);
  assert.equal(announcedLivekitUrl({ livekitUrl: 42 }), null);
  assert.equal(announcedLivekitUrl(null), null);
});
