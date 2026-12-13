import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeError } from '../src/log.js';

test('describeError shows the cause behind "fetch failed"', () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1234'), { code: 'ECONNREFUSED' });
  const err = new TypeError('fetch failed', { cause });
  assert.equal(describeError(err), 'fetch failed (cause: connect ECONNREFUSED 127.0.0.1:1234)');
});

test('describeError lists every error of an AggregateError and adds a missing code', () => {
  const a = Object.assign(new Error('connect refused ::1'), { code: 'ECONNREFUSED' });
  const b = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
  assert.equal(describeError(new AggregateError([a, b], 'all failed')), 'all failed (connect refused ::1 [ECONNREFUSED]; timeout [ETIMEDOUT])');
});

test('describeError handles non-errors and cyclic causes', () => {
  assert.equal(describeError('plain'), 'plain');
  const e: Error & { cause?: unknown } = new Error('loop');
  e.cause = e;
  assert.ok(describeError(e).startsWith('loop (cause: loop'));
});

test('httpError carries the reason LM Studio gives', async () => {
  const { httpError } = await import('../src/triage/lmstudio.js');
  const json = await httpError(new Response(JSON.stringify({ error: { message: 'model needs 47 GB' } }), { status: 400 }));
  assert.equal(json.message, 'LM Studio HTTP 400: model needs 47 GB');
  const text = await httpError(new Response('boom', { status: 502 }));
  assert.equal(text.message, 'LM Studio HTTP 502: boom');
  assert.equal((await httpError(new Response('', { status: 500 }))).message, 'LM Studio HTTP 500');
});
