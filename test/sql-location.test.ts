import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const src = path.resolve(import.meta.dirname, '..', 'src');

test('all SQL lives in src/db: no other module queries or opens a pool', () => {
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.startsWith(`db${path.sep}`))
    .filter((f) => /\.query\(|new (pg\.)?(Pool|Client|Cursor)\b|`\s*(SELECT|INSERT INTO|UPDATE|DELETE FROM|WITH)\s/.test(readFileSync(path.join(src, f), 'utf8')));
  assert.deepEqual(offenders, []);
});
