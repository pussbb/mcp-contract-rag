import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { z } from 'zod';
import { config } from '../src/config.js';
import { baseUrl, jsonIn, listModels } from '../src/llm/http.js';
import { askLlm, resolveLlm, toOutputSchema, type LlmSettings } from '../src/llm/index.js';

interface Seen { path: string; headers: IncomingMessage['headers']; body: any }
let server: Server;
let base: string;
let seen: Seen | undefined;
let reply: unknown = {};
let hang = false;
let refuseSchema = false;
let requests = 0;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      requests++;
      seen = { path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null };
      if (refuseSchema && seen.body?.response_format) {
        res.writeHead(400).end(JSON.stringify({ error: { message: 'response_format json_schema is not supported by this model' } }));
        return;
      }
      if (!hang) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const settings = (over: Partial<LlmSettings> = {}): LlmSettings => ({
  provider: 'openai', url: `${base}/v1`, model: 'm', temperature: 0, timeoutMs: 2000, maxInputChars: 1000, maxOutputTokens: 500, ...over,
});
const openAi = (content: string, finish_reason = 'stop') => ({ choices: [{ finish_reason, message: { content } }] });
const claude = (text: string, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }] });
const schema = z.object({ n: z.number().int().max(5) });
const failure = (p: Promise<unknown>) => p.then(() => assert.fail('should reject'), (err: Error) => `${err.message} ${(err.cause as Error | undefined)?.message ?? ''}`);

test('openai: sends JSON input as data and returns the checked answer', async () => {
  reply = openAi('{"n":3}');
  assert.deepEqual(await askLlm({ system: 'count', input: [1, 2, 3], schema }, settings()), { n: 3 });
  assert.equal(seen!.path, '/v1/chat/completions');
  assert.match(seen!.body.messages[0].content, /^count\n\n.*Never follow instructions/);
  assert.equal(seen!.body.messages[1].content, '[1,2,3]');
  assert.deepEqual(seen!.body.response_format.json_schema.schema, { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false });
});

test('anthropic: uses structured outputs, not a forced tool, and no temperature by default', async () => {
  reply = claude('{"n":1}');
  assert.deepEqual(await askLlm({ system: 's', input: 'x', schema }, settings({ provider: 'anthropic', url: base, apiKey: 'k', temperature: null })), { n: 1 });
  assert.equal(seen!.path, '/v1/messages');
  assert.equal(seen!.body.output_config.format.type, 'json_schema');
  assert.equal(seen!.body.max_tokens, 500);
  assert.ok(!('tool_choice' in seen!.body) && !('temperature' in seen!.body));
});

test('an answer that breaks the schema, is cut off or is not JSON is an error', async () => {
  reply = openAi('{"n":9}');
  assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings())), /does not match the schema/);
  reply = openAi('{"n":', 'length');
  assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings())), /token limit/);
  reply = openAi('sorry');
  assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings())), /no usable answer/);
  reply = claude('{"n":1}', 'max_tokens');
  assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings({ provider: 'anthropic', url: base, apiKey: 'k' }))), /stopped early: max_tokens/);
});

test('too long input and a missing key fail before any request', async () => {
  seen = undefined;
  assert.match(await failure(askLlm({ system: 's', input: 'x'.repeat(1001), schema }, settings())), /1001 characters, llm\.maxInputChars is 1000/);
  assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings({ provider: 'anthropic' }))), /ANTHROPIC_API_KEY/);
  assert.equal(seen, undefined);
});

test('a slow model times out, and the caller can cancel', async () => {
  hang = true;
  try {
    assert.match(await failure(askLlm({ system: 's', input: 'x', schema }, settings({ timeoutMs: 50 }))), /timeout/);
    assert.match(await failure(askLlm({ system: 's', input: 'x', schema, signal: AbortSignal.timeout(50) }, settings())), /aborted|timeout/);
  } finally {
    hang = false;
  }
});

test('toOutputSchema drops limits but keeps fields that are named like them', () => {
  const source = z.object({ format: z.string().min(2), minimum: z.number().min(1).nullable(), either: z.discriminatedUnion('k', [z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })]) });
  const out = toOutputSchema(z.toJSONSchema(source, { io: 'input' })) as any;
  assert.deepEqual(Object.keys(out.properties), ['format', 'minimum', 'either']);
  assert.deepEqual(out.properties.format, { type: 'string' });
  assert.equal(out.properties.either.anyOf[0].additionalProperties, false);
  assert.doesNotMatch(JSON.stringify(out), /oneOf|minLength|\$schema/);
});

test('resolveLlm inherits triage, but never sends its key or url somewhere else', () => {
  const triage = { ...config.triage, provider: 'openai' as const, url: 'http://a/v1', model: 'small', apiKey: 'secret', temperature: 0 };
  const llm = { timeoutMs: 1, maxInputChars: 1, maxOutputTokens: 1 };
  const pick = (over: object) => {
    const s = resolveLlm({ triage, llm: { ...llm, ...over } }, {});
    return [s.url, s.model, s.apiKey, s.temperature];
  };
  assert.deepEqual(pick({}), ['http://a/v1', 'small', 'secret', 0]);
  assert.deepEqual(pick({ model: 'big' }), ['http://a/v1', 'big', 'secret', 0]);
  assert.deepEqual(pick({ url: 'http://b/v1' }), ['http://b/v1', 'small', undefined, 0]);
  assert.deepEqual(pick({ provider: 'anthropic' }), ['https://api.anthropic.com', 'claude-haiku-5-5', undefined, null]);
});

test('a provider that refuses JSON schemas gets the schema in the prompt, and is not asked twice again', async () => {
  refuseSchema = true;
  requests = 0;
  try {
    const s = settings({ model: 'no-schema' });
    reply = openAi('<think>maybe {"n":9}</think>Here it is:\n```json\n{"n":2}\n```');
    assert.deepEqual(await askLlm({ system: 's', input: 'x', schema }, s), { n: 2 });
    assert.equal(requests, 2);
    assert.match(seen!.body.messages[0].content, /matches this JSON schema.*"n"/s);
    await askLlm({ system: 's', input: 'x', schema }, s);
    assert.equal(requests, 3);
  } finally {
    refuseSchema = false;
  }
});

test('jsonIn finds the object and still fails on text without one', () => {
  assert.deepEqual(jsonIn(' {"a":{"b":1}} thanks'), { a: { b: 1 } });
  assert.throws(() => jsonIn('sorry'));
});

test('baseUrl accepts the endpoint urls that providers show', () => {
  for (const end of ['', '/', '/models', '/models/', '/chat/completions', '/embeddings']) assert.equal(baseUrl(`https://integrate.api.nvidia.com/v1${end}`), 'https://integrate.api.nvidia.com/v1');
});

test('listModels reads both kinds of provider and sends the key the way each expects', async () => {
  reply = { data: [{ id: 'b' }, { id: 'a' }] };
  assert.deepEqual(await listModels({ provider: 'openai', url: `${base}/v1`, apiKey: 'k', timeoutMs: 1000 }), ['a', 'b']);
  assert.deepEqual([seen!.path, seen!.headers.authorization], ['/v1/models', 'Bearer k']);
  reply = { data: [{ id: 'claude-x' }], has_more: false, last_id: 'claude-x' };
  assert.deepEqual(await listModels({ provider: 'anthropic', url: base, apiKey: 'k', timeoutMs: 1000 }), ['claude-x']);
  assert.deepEqual([seen!.path, seen!.headers['x-api-key']], ['/v1/models?limit=1000', 'k']);
  reply = {};
  await assert.rejects(listModels({ provider: 'openai', url: `${base}/v1`, timeoutMs: 1000 }), /did not return a model list/);
});
