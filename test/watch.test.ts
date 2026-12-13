import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDebounced, isRelevantChange, watchServices } from '../src/parser/watch.js';

/** Manual timers: `fire()` runs the pending callback. */
function fakeTimers() {
  let pending: (() => void) | null = null;
  return {
    timers: { set: (cb: () => void) => ((pending = cb), 1), clear: () => { pending = null; } },
    hasPending: () => pending !== null,
    fire: () => { const cb = pending; pending = null; cb?.(); },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('debounce collapses a burst of changes into one run', async () => {
  const t = fakeTimers();
  let runs = 0;
  const trigger = createDebounced(async () => { runs++; }, 500, t.timers);
  trigger(); trigger(); trigger();
  assert.equal(runs, 0);
  t.fire();
  await tick();
  assert.equal(runs, 1);
  assert.equal(t.hasPending(), false);
});

test('a change during a run schedules exactly one more run afterwards', async () => {
  const t = fakeTimers();
  let runs = 0;
  let release: () => void = () => {};
  const trigger = createDebounced(() => { runs++; return new Promise<void>((r) => (release = r)); }, 10, t.timers);
  trigger();
  t.fire(); // first run starts and blocks
  trigger(); trigger(); // arrive while running
  assert.equal(t.hasPending(), false); // not scheduled until the run ends
  release();
  await tick();
  assert.equal(t.hasPending(), true);
  t.fire();
  await tick();
  assert.equal(runs, 2);
  release();
});

test('only source and doc files outside ignored directories count as changes', () => {
  assert.equal(isRelevantChange('src/app.ts', []), true);
  assert.equal(isRelevantChange('app/utils/money.py', []), true);
  assert.equal(isRelevantChange('docs/readme.md', []), true);
  assert.equal(isRelevantChange('node_modules/x/index.js', []), false);
  assert.equal(isRelevantChange('src/generated/api.ts', ['generated']), false);
  assert.equal(isRelevantChange('image.png', []), false);
  assert.equal(isRelevantChange('src/app.ts~', []), false);
});

test('watchServices also watches docsDirs outside the root and skips missing ones', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'watch-docs-'));
  mkdirSync(path.join(repo, 'src'));
  mkdirSync(path.join(repo, 'docs'));
  const service = { name: 's', root: path.join(repo, 'src'), ignoreDirs: [], graphqlDirs: [], docsDirs: [path.join(repo, 'docs'), path.join(repo, 'missing')] };
  let calls = 0;
  const stop = watchServices([service], async () => { calls++; }, 20);
  try {
    // A recursive watch can take a moment to arm, so keep touching the file until the first event arrives.
    for (let i = 0; i < 50 && !calls; i++) {
      writeFileSync(path.join(repo, 'docs', 'new.md'), `# new ${i}`);
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(calls >= 1);
  } finally {
    stop();
  }
});
