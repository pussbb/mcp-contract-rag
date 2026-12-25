import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { isReadStatement } from '../src/db/index.js';
import { DEFAULT_FAILURE_PATTERN } from '../src/config.js';
import { shortenCells } from '../src/plugins/database.js';
import { validatePlugin } from '../src/plugins/loader.js';
import { failureLines, runCommand } from '../src/plugins/run-command.js';

const check = (command: string | string[], timeoutMs = 10_000) => ({
  name: 'c', command, cwd: process.cwd(), timeoutMs,
  failurePattern: '^FAIL',
});

test('validatePlugin accepts a plugin and rejects bad shapes and taken names', () => {
  const tool = { name: 'my_tool', description: 'd', run: () => 1, inputSchema: z.object({}) };
  assert.equal(validatePlugin({ name: 'p', tools: [tool] }, new Set()).tools.length, 1);
  assert.throws(() => validatePlugin(undefined, new Set()), /must return/);
  assert.throws(() => validatePlugin({ name: 'p', tools: [{ ...tool, name: 'Bad-Name' }] }, new Set()), /snake_case/);
  assert.throws(() => validatePlugin({ name: 'p', tools: [tool] }, new Set(['my_tool'])), /already in use/);
  assert.throws(() => validatePlugin({ name: 'p', tools: [tool, tool] }, new Set()), /already in use/);
  assert.throws(() => validatePlugin({ name: 'p', tools: [{ ...tool, run: undefined }] }, new Set()), /run function/);
  assert.throws(() => validatePlugin({ name: 'p', tools: [{ ...tool, inputSchema: { a: 1 } }] }, new Set()), /inputSchema/);
});

test('isReadStatement lets reads through and stops everything else', () => {
  for (const sql of ['SELECT 1', ' -- c\n select 1', '/* x */ WITH a AS (SELECT 1) SELECT * FROM a', '(SELECT 1) UNION (SELECT 2)', 'explain select 1']) assert.ok(isReadStatement(sql), sql);
  for (const sql of ["COPY t TO PROGRAM 'sh'", 'COMMIT', 'SET x = 1', 'DELETE FROM t', '/* select */ DROP TABLE t', '-- select\nupdate t set a = 1', '', 'selection']) assert.ok(!isReadStatement(sql), sql);
});

test('runCommand reports passed, failed, missing and timed out commands', async () => {
  const node = process.execPath;
  const [ok, failed, missing, slow] = await Promise.all([
    runCommand(check([node, '-e', 'console.log("fine")']), 100),
    runCommand(check([node, '-e', 'console.log("\\x1b[31mFAIL a\\x1b[0m\\nother\\nFAIL a"); process.exit(3)']), 100),
    runCommand(check(['/nonexistent/program']), 100),
    runCommand(check('sleep 30 & sleep 30', 300), 100), // the shell's own children must die too, or this waits 30 s
  ]);
  assert.deepEqual([ok!.status, ok!.exitCode, ok!.failures], ['passed', 0, []]);
  assert.deepEqual([failed!.status, failed!.exitCode, failed!.failures], ['failed', 3, ['FAIL a']]);
  assert.equal(missing!.status, 'error');
  assert.match(missing!.output, /ENOENT/);
  assert.equal(slow!.status, 'timeout');
  assert.ok(slow!.durationMs < 5000);
});

test('the default failure pattern finds failures of common tools and skips normal lines', () => {
  const bad = ['✖ adds numbers (1ms)', 'not ok 3 - x', 'FAILED tests/test_a.py::test_b - AssertionError', '--- FAIL: TestX (0.00s)', "src/a.ts(3,1): error TS2322: Type 'x'", 'a.cs(1,2): error CS1002: ; expected', 'TypeError: x is not a function'];
  const good = ['✔ works', 'ok 1 - y', 'ℹ fail 0', '0 errors', 'compiled without error'];
  assert.deepEqual(failureLines([...bad, ...good].join('\n'), DEFAULT_FAILURE_PATTERN), bad);
});

test('shortenCells cuts long text and JSON and leaves other values', () => {
  const date = new Date(0);
  const out = shortenCells({ a: 'x'.repeat(5000), b: 1, c: null, d: date, e: { k: 'short' } });
  assert.match(out.a as string, /… \(5000 characters\)$/);
  assert.deepEqual([out.b, out.c, out.d, out.e], [1, null, date, { k: 'short' }]);
});
