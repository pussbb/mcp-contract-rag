import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runExtractor } from '../src/parser/external.js';

test('an extractor that exits without reading stdin rejects instead of crashing the process', async () => {
  const big = { 'a.py': 'x'.repeat(5_000_000) };
  await assert.rejects(runExtractor(process.execPath, ['-e', 'process.exit(3)'], big), /Extractor failed/);
});
