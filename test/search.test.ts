import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifiers, tokenize } from '../src/db/search.js';

test('tokenize splits camelCase, PascalCase, snake_case and keeps short real words', () => {
  assert.deepEqual(tokenize('getUserById'), ['get', 'user', 'id']);
  assert.deepEqual(tokenize('get_user_by_id'), ['get', 'user', 'id']);
  assert.deepEqual(tokenize('parseHTTPResponse'), ['parse', 'http', 'response']);
  assert.deepEqual(tokenize('db pool'), ['db', 'pool']);
});

test('tokenize drops stopwords and duplicates but keeps code-ish words', () => {
  assert.deepEqual(tokenize('please add the file loader function'), ['file', 'loader', 'function']);
  assert.deepEqual(tokenize('user User USER'), ['user']);
});

test('identifiers returns only multi-part words, normalized', () => {
  assert.deepEqual(identifiers('use getUserById and get_user_by_id here'), ['getuserbyid']);
  assert.deepEqual(identifiers('find the user loader'), []);
});
