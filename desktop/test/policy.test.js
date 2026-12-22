'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  originOf,
  classifyNavigation,
  isSafeExternalUrl,
  isTrustedServerUrl,
  isPermissionAllowed,
} = require('../src/policy');

const SETUP = 'file:///opt/discord2/resources/app.asar/ui/index.html';
const SERVER = 'https://chat.example.com:18178';

test('originOf normalizes http(s) URLs and rejects others', () => {
  assert.equal(originOf('https://chat.example.com:18178/rooms/1?x=1'), SERVER);
  assert.equal(originOf('file:///etc/passwd'), null);
  assert.equal(originOf('not a url'), null);
});

test('from the server picker the user may open any HTTPS server', () => {
  assert.equal(classifyNavigation({ currentUrl: SETUP, targetUrl: 'https://other.example/', serverOrigin: null }), 'allow');
  assert.equal(classifyNavigation({ currentUrl: SETUP, targetUrl: 'http://insecure.example/', serverOrigin: null }), 'external');
  assert.equal(classifyNavigation({ currentUrl: SETUP, targetUrl: 'file:///etc/passwd', serverOrigin: null }), 'deny');
});

test('inside the server only same-origin navigation stays in the app', () => {
  const currentUrl = `${SERVER}/app`;
  assert.equal(classifyNavigation({ currentUrl, targetUrl: `${SERVER}/login`, serverOrigin: SERVER }), 'allow');
  assert.equal(classifyNavigation({ currentUrl, targetUrl: 'https://youtube.com/watch?v=1', serverOrigin: SERVER }), 'external');
  assert.equal(classifyNavigation({ currentUrl, targetUrl: 'javascript:alert(1)', serverOrigin: SERVER }), 'deny');
  assert.equal(classifyNavigation({ currentUrl, targetUrl: SETUP, serverOrigin: SERVER }), 'deny');
});

test('only http(s)/mailto links are handed to the OS', () => {
  assert.equal(isSafeExternalUrl('https://example.com'), true);
  assert.equal(isSafeExternalUrl('mailto:a@b.c'), true);
  assert.equal(isSafeExternalUrl('file:///bin/sh'), false);
  assert.equal(isSafeExternalUrl('smb://host/share'), false);
});

test('trusted server requires HTTPS and an exact origin match', () => {
  assert.equal(isTrustedServerUrl(`${SERVER}/x`, SERVER), true);
  assert.equal(isTrustedServerUrl('https://chat.example.com/x', SERVER), false);
  assert.equal(isTrustedServerUrl('http://chat.example.com:18178/x', 'http://chat.example.com:18178'), false);
  assert.equal(isTrustedServerUrl(`${SERVER}/x`, null), false);
});

test('media permissions are granted only to the trusted server page', () => {
  assert.equal(isPermissionAllowed({ permission: 'media', topLevelUrl: `${SERVER}/`, serverOrigin: SERVER }), true);
  assert.equal(isPermissionAllowed({ permission: 'fullscreen', topLevelUrl: `${SERVER}/`, serverOrigin: SERVER }), true);
  assert.equal(isPermissionAllowed({ permission: 'geolocation', topLevelUrl: `${SERVER}/`, serverOrigin: SERVER }), false);
  assert.equal(isPermissionAllowed({ permission: 'media', topLevelUrl: SETUP, serverOrigin: SERVER }), false);
  assert.equal(isPermissionAllowed({ permission: 'media', topLevelUrl: 'https://evil.example/', serverOrigin: SERVER }), false);
});

test('checkJoinRoomUrl: wss only (ws to loopback), and flags another host', () => {
  const { checkJoinRoomUrl } = require('../src/policy');
  const server = 'https://disc2.duckdns.org:18178';
  assert.deepEqual(checkJoinRoomUrl('wss://disc2.duckdns.org:18178/livekit', server), { ok: true, sameHost: true, host: 'disc2.duckdns.org' });
  assert.deepEqual(checkJoinRoomUrl('wss://yo.example.com:18178/livekit', server), { ok: true, sameHost: false, host: 'yo.example.com' });
  assert.equal(checkJoinRoomUrl('ws://evil.example/livekit', server).ok, false);
  assert.equal(checkJoinRoomUrl('https://disc2.duckdns.org/livekit', server).ok, false);
  assert.equal(checkJoinRoomUrl('ws://127.0.0.1:7880', server).ok, true);
  assert.equal(checkJoinRoomUrl('not a url', server).ok, false);
  assert.equal(checkJoinRoomUrl(undefined, server).ok, false);
  assert.equal(checkJoinRoomUrl('wss://disc2.duckdns.org/livekit', null).sameHost, false);
});
