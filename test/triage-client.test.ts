import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { config, loadConfig } from '../src/config.js';
import { resolveTriage, selectIndexes, type TriageSettings } from '../src/triage/client.js';

interface Seen { path: string; headers: IncomingMessage['headers']; body: any }
let server: Server;
let base: string;
let seen: Seen;
let reply: { status: number; body: unknown } = { status: 200, body: {} };

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen = { path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null };
      res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const prompt = { system: 'pick', user: 'which?' };
const settings = (over: Partial<TriageSettings>): TriageSettings => ({
  provider: 'openai', url: base, model: 'm', temperature: 0, timeoutMs: 2000, ...over,
});

test('openai: posts to /chat/completions with a bearer key and returns valid distinct indexes', async () => {
  reply = { status: 200, body: { choices: [{ message: { content: '{"selected":[1,0,9,1,-2,"x"]}' } }] } };
  const picked = await selectIndexes(prompt, 3, settings({ url: `${base}/v1`, apiKey: 'sk-test', model: 'gpt-x' }));
  assert.deepEqual(picked, [1, 0]);
  assert.equal(seen.path, '/v1/chat/completions');
  assert.equal(seen.headers.authorization, 'Bearer sk-test');
  assert.equal(seen.body.model, 'gpt-x');
  assert.equal(seen.body.temperature, 0);
  assert.equal(seen.body.response_format.type, 'json_schema');
  assert.deepEqual(seen.body.messages.map((m: { role: string }) => m.role), ['system', 'user']);
});

test('openai: no key sends no Authorization header, and a null temperature is omitted', async () => {
  reply = { status: 200, body: { choices: [{ message: { content: '{"selected":[0]}' } }] } };
  await selectIndexes(prompt, 1, settings({ url: `${base}/v1`, temperature: null }));
  assert.equal(seen.headers.authorization, undefined);
  assert.ok(!('temperature' in seen.body));
});

test('anthropic: calls /v1/messages with x-api-key and a forced tool, and reads the tool input', async () => {
  reply = { status: 200, body: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'select', input: { selected: [2, 0] } }] } };
  const picked = await selectIndexes(prompt, 3, settings({ provider: 'anthropic', apiKey: 'ak-test', model: 'claude-haiku-5-5' }));
  assert.deepEqual(picked, [2, 0]);
  assert.equal(seen.path, '/v1/messages');
  assert.equal(seen.headers['x-api-key'], 'ak-test');
  assert.equal(seen.headers['anthropic-version'], '2023-06-01');
  assert.equal(seen.headers.authorization, undefined);
  assert.equal(seen.body.model, 'claude-haiku-5-5');
  assert.equal(seen.body.system, 'pick');
  assert.deepEqual(seen.body.tool_choice, { type: 'tool', name: 'select' });
  assert.equal(seen.body.tools[0].input_schema.required[0], 'selected');
  assert.ok(seen.body.max_tokens > 0);
});

test('anthropic: a base URL that already ends in /v1 is not doubled', async () => {
  reply = { status: 200, body: { content: [{ type: 'tool_use', input: { selected: [0] } }] } };
  await selectIndexes(prompt, 1, settings({ provider: 'anthropic', apiKey: 'k', url: `${base}/v1` }));
  assert.equal(seen.path, '/v1/messages');
});

test('anthropic: no API key fails with a message that says what to set', async () => {
  await assert.rejects(selectIndexes(prompt, 1, settings({ provider: 'anthropic' })), /ANTHROPIC_API_KEY/);
});

test('anthropic: an API error carries the provider reason', async () => {
  reply = { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
  await assert.rejects(selectIndexes(prompt, 1, settings({ provider: 'anthropic', apiKey: 'bad' })), /Anthropic API HTTP 401: invalid x-api-key/);
});

test('a reply without a usable selection is an error, not an empty pick', async () => {
  reply = { status: 200, body: { content: [{ type: 'text', text: 'no tool call' }] } };
  await assert.rejects(selectIndexes(prompt, 1, settings({ provider: 'anthropic', apiKey: 'k' })), /malformed triage response/);
});

test('resolveTriage fills provider defaults and reads the key from the environment', () => {
  const base = { ...config.triage, url: undefined, model: undefined, apiKey: undefined };
  const local = resolveTriage({ ...base, provider: 'openai' }, {});
  assert.deepEqual([local.url, local.model, local.apiKey], ['http://localhost:1234/v1', 'local-model', undefined]);
  const hosted = resolveTriage({ ...base, provider: 'anthropic' }, { ANTHROPIC_API_KEY: 'from-env', OPENAI_API_KEY: 'wrong' });
  assert.deepEqual([hosted.url, hosted.model, hosted.apiKey], ['https://api.anthropic.com', 'claude-haiku-5-5', 'from-env']);
  const openai = resolveTriage({ ...base, provider: 'openai', url: 'https://api.openai.com/v1/', model: 'gpt-4o-mini' }, { OPENAI_API_KEY: 'sk-env' });
  assert.deepEqual([openai.url, openai.model, openai.apiKey], ['https://api.openai.com/v1', 'gpt-4o-mini', 'sk-env']);
  assert.equal(resolveTriage({ ...base, apiKey: 'explicit' }, { OPENAI_API_KEY: 'sk-env' }).apiKey, 'explicit');
});

test('the default temperature is 0 for openai and left out for anthropic; a set value always wins', () => {
  const at = (provider: 'openai' | 'anthropic', temperature?: number | null) => resolveTriage({ ...config.triage, provider, temperature }, {}).temperature;
  assert.deepEqual([at('openai'), at('anthropic')], [0, null]); // current Claude models answer 400 to any value but 1
  assert.deepEqual([at('openai', null), at('openai', 0.5), at('anthropic', 1)], [null, 0.5, 1]);
});

test('the config leaves an unset temperature unset, so that the provider decides', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crag-temperature-'));
  const file = path.join(dir, 'contract-rag.yaml');
  writeFileSync(file, 'triage: { provider: anthropic }\n');
  assert.equal(resolveTriage(loadConfig(file).triage, {}).temperature, null);
  rmSync(dir, { recursive: true });
});
