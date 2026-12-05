import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Breaker } from '../src/triage/breaker.js';

test('breaker opens after a failure, closes after the cooldown or a success', () => {
  let now = 1000;
  const b = new Breaker(() => 500, () => now);
  assert.equal(b.isOpen, false);
  b.fail();
  assert.equal(b.isOpen, true);
  now += 499;
  assert.equal(b.isOpen, true);
  now += 1;
  assert.equal(b.isOpen, false);
  b.fail();
  b.succeed();
  assert.equal(b.isOpen, false);
});

test('a zero cooldown never opens the breaker', () => {
  const b = new Breaker(() => 0, () => 5);
  b.fail();
  assert.equal(b.isOpen, false);
});
