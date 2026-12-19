import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { config } from '../src/config.js';
import { embedTexts, exportText, resolveEmbeddings, toVectorLiteral, type EmbeddingSettings } from '../src/embeddings/client.js';

let server: Server;
let base: string;
let seen: { path: string; auth?: string; body: any };
let reply: { status: number; body: unknown } = { status: 200, body: {} };

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen = { path: req.url ?? '', auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null };
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const settings = (over: Partial<EmbeddingSettings> = {}): EmbeddingSettings => ({
  url: `${base}/v1`, model: 'm', dimensions: 2, documentPrefix: 'search_document: ', queryPrefix: 'search_query: ', timeoutMs: 2000, ...over,
});

test('posts the prefixed texts to /embeddings and returns vectors in input order', async () => {
  reply = { status: 200, body: { data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] } };
  const out = await embedTexts(['a', 'b'], 'document', settings({ apiKey: 'sk-test' }));
  assert.deepEqual(out, [[1, 0], [0, 1]]);
  assert.equal(seen.path, '/v1/embeddings');
  assert.equal(seen.auth, 'Bearer sk-test');
  assert.deepEqual(seen.body, { model: 'm', input: ['search_document: a', 'search_document: b'] });
});

test('a query uses the query prefix, and no key sends no Authorization header', async () => {
  reply = { status: 200, body: { data: [{ index: 0, embedding: [1, 0] }] } };
  await embedTexts(['find'], 'query', settings());
  assert.deepEqual(seen.body.input, ['search_query: find']);
  assert.equal(seen.auth, undefined);
});

test('a vector of the wrong size, a wrong count and an HTTP error all throw', async () => {
  reply = { status: 200, body: { data: [{ index: 0, embedding: [1, 2, 3] }] } };
  await assert.rejects(embedTexts(['a'], 'document', settings()), /3 dimensions, embeddings.dimensions is 2/);
  reply = { status: 200, body: { data: [] } };
  await assert.rejects(embedTexts(['a'], 'document', settings()), /0 vectors for 1 texts/);
  reply = { status: 400, body: { error: { message: 'model not loaded' } } };
  await assert.rejects(embedTexts(['a'], 'document', settings()), /HTTP 400: model not loaded/);
});

test('no texts makes no request', async () => {
  seen = { path: '', body: null };
  assert.deepEqual(await embedTexts([], 'document', settings()), []);
  assert.equal(seen.path, '');
});

test('resolveEmbeddings strips trailing slashes and falls back to OPENAI_API_KEY', () => {
  const s = resolveEmbeddings({ ...config.embeddings, url: 'http://h/v1///' }, { OPENAI_API_KEY: 'k' });
  assert.equal(s.url, 'http://h/v1');
  assert.equal(s.apiKey, 'k');
});

test('exportText splits identifiers into words and caps the signature', () => {
  const t = exportText({ name: 'getUserByID', type: 'function', description: 'Loads a user', signature: 'x'.repeat(5000) });
  assert.match(t, /^function getUserByID \(get User By ID\)\nLoads a user\nx{1000}$/);
});

test('toVectorLiteral formats a pgvector literal', () => {
  assert.equal(toVectorLiteral([0.5, -1, 2]), '[0.5,-1,2]');
});
