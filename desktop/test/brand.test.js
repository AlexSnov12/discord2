'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { APP_NAME } = require('../src/brand');

test('the visible name is Concord, never «Discord 2» nor «Yo y los…»', () => {
  assert.equal(APP_NAME, 'Concord');
  assert.doesNotMatch(APP_NAME, /discord|yo y los/i);
});
