import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeParam, text } from '../src/server/input.js';

test('text() accepts ordinary strings and rejects NUL bytes', () => {
  assert.equal(text().parse('getUser'), 'getUser');
  assert.equal(text().safeParse('a\0b').success, false);
});

test('decodeParam decodes and rejects an encoded NUL', () => {
  assert.equal(decodeParam('my%20svc'), 'my svc');
  assert.throws(() => decodeParam('a%00b'), /Invalid service name/);
});
