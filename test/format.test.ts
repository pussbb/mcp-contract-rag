import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capped, compact, reply } from '../src/server/format.js';

test('compact has no indentation and drops null fields but keeps empty arrays, zero and false', () => {
  const text = compact({ a: null, b: [], c: 0, d: false, e: { f: null, g: 'x' } });
  assert.equal(text, '{"b":[],"c":0,"d":false,"e":{"g":"x"}}');
});

test('reply wraps compact JSON as one text block', () => {
  assert.deepEqual(reply({ x: 1 }), { content: [{ type: 'text', text: '{"x":1}' }] });
});

test('capped marks a list that reached its cap and leaves shorter lists alone', () => {
  assert.deepEqual(capped([1, 2], 3), [1, 2]);
  assert.deepEqual(capped([1, 2, 3], 3), { truncated: true, max: 3, results: [1, 2, 3] });
  assert.deepEqual(capped([], 3), []);
});
