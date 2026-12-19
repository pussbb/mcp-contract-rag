import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifiers, tokenize, withCopies, type Contract } from '../src/db/search.js';

test('tokenize splits camelCase, PascalCase, snake_case and skips two-letter parts unless nothing else is left', () => {
  assert.deepEqual(tokenize('getUserById'), ['get', 'user']);
  assert.deepEqual(tokenize('get_user_by_id'), ['get', 'user']);
  assert.deepEqual(tokenize('parseHTTPResponse'), ['parse', 'http', 'response']);
  assert.deepEqual(tokenize('db pool'), ['pool']);
  assert.deepEqual(tokenize('db'), ['db']);
  assert.deepEqual(tokenize('id db'), ['id', 'db']);
});

test('tokenize drops stopwords and duplicates but keeps code-ish words', () => {
  assert.deepEqual(tokenize('please add the file loader function'), ['file', 'loader', 'function']);
  assert.deepEqual(tokenize('user User USER'), ['user']);
});

test('identifiers returns only multi-part words, normalized', () => {
  assert.deepEqual(identifiers('use getUserById and get_user_by_id here'), ['getuserbyid']);
  assert.deepEqual(identifiers('find the user loader'), []);
});

const contract = (service: string, path: string, name: string, signature: string): Contract =>
  ({ id: 1, service, language: 'python', path, name, type: 'function', signature, description: null, usedBy: 0 });
const copy = (service: string, path: string, name: string, signature: string) => ({ service, path, name, signature });

test('withCopies lists the other locations of the same name and signature, not the row itself', () => {
  const rows = [contract('src', 'app/a.py', 'upload_files', 'def f(x)'), contract('src', 'b.py', 'other_fn', 'def g()')];
  const out = withCopies(rows, [
    copy('src', 'app/a.py', 'upload_files', 'def f(x)'),
    copy('project', 'src/app/a.py', 'upload_files', 'def f(x)'),
    copy('csserver', 'routes/a.py', 'upload_files', 'def f(x)'),
    copy('src', 'b.py', 'other_fn', 'def g()'),
  ]);
  assert.deepEqual(out[0]!.alsoIn, ['csserver:routes/a.py', 'project:src/app/a.py']);
  assert.equal(out[1]!.alsoIn, undefined);
  assert.equal(rows[0]!.alsoIn, undefined, 'the input rows are not mutated');
});

test('withCopies ignores the same name with a different signature', () => {
  const out = withCopies([contract('src', 'a.py', 'send', 'async def send(db)')], [
    copy('src', 'a.py', 'send', 'async def send(db)'),
    copy('project', 'old.py', 'send', 'def send(id)'),
  ]);
  assert.equal(out[0]!.alsoIn, undefined);
});
