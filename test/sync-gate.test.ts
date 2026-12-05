import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSyncGate } from '../src/server/sync-gate.js';

test('gate runs sync, shares an in-flight run and throttles by interval', async () => {
  let now = 0;
  let runs = 0;
  let release: () => void = () => {};
  const gate = createSyncGate(() => { runs++; return new Promise<void>((r) => (release = r)); }, () => 1000, () => now, () => {});

  const a = gate();
  const b = gate();
  assert.equal(runs, 1); // concurrent callers share one run
  release();
  await Promise.all([a, b]);

  now = 999;
  await gate();
  assert.equal(runs, 1); // within the interval
  now = 1000;
  const c = gate();
  release();
  await c;
  assert.equal(runs, 2);
});

test('a failing sync is logged, resolves, and is retried after the interval', async () => {
  let now = 0;
  const logs: string[] = [];
  let runs = 0;
  const gate = createSyncGate(async () => { runs++; throw new Error('db down'); }, () => 10, () => now, (m) => logs.push(m));
  await gate();
  assert.match(logs[0]!, /db down/);
  await gate();
  assert.equal(runs, 1);
  now = 10;
  await gate();
  assert.equal(runs, 2);
});

test('an interval of 0 syncs on every call', async () => {
  let runs = 0;
  const gate = createSyncGate(async () => { runs++; }, () => 0, () => 5, () => {});
  await gate();
  await gate();
  assert.equal(runs, 2);
});
