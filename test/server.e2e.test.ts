import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import pg from 'pg';
import { BUILTIN_TOOLS } from '../src/server/tool-names.js';

// End-to-end: index the fixtures into a throwaway PostgreSQL schema, then call the real MCP server.
// Skipped when PostgreSQL is not reachable.
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const SCHEMA = 'contract_rag_test';
const repo = path.resolve(import.meta.dirname, '..');

const admin = new pg.Pool({ connectionString: url, max: 1 });
const dbUp = await admin.query('SELECT 1').then(() => true, () => false);

let client: Client;
let configFile = '';
const liveDir = mkdtempSync(path.join(tmpdir(), 'crag-live-'));
const docsDir = mkdtempSync(path.join(tmpdir(), 'crag-docs-'));
const apiDir = mkdtempSync(path.join(tmpdir(), 'crag-api-'));
const gqlDir = mkdtempSync(path.join(tmpdir(), 'crag-gql-'));
const i18nDir = mkdtempSync(path.join(tmpdir(), 'crag-i18n-'));
const call = async (name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]!.text;
  assert.ok(!res.isError, text);
  return JSON.parse(text);
};

before(async () => {
  if (!dbUp) return;
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  writeFileSync(path.join(liveDir, 'a.py'), 'def first_helper():\n    return 1\n');
  mkdirSync(path.join(liveDir, 'docs'));
  writeFileSync(path.join(liveDir, 'docs', 'authentication.md'), 'Authentication auth login token.');
  writeFileSync(path.join(docsDir, 'a.py'), 'def z_helper():\n    return 3\n');
  mkdirSync(path.join(docsDir, 'docs'));
  writeFileSync(path.join(docsDir, 'docs', 'security.md'), 'Authentication auth login token validation.');
  writeFileSync(path.join(docsDir, 'docs', 'design.md'), 'The lead architect and the analyst reviewed it; we analyze the results.');
  mkdirSync(path.join(i18nDir, 'src', 'locales'), { recursive: true });
  writeFileSync(path.join(i18nDir, 'src', 'locales', 'en.json'), JSON.stringify({ impersonation: { banner: 'You are viewing the app as {{name}}', exit: 'Back to my account' } }));
  writeFileSync(path.join(i18nDir, 'src', 'locales', 'de.json'), JSON.stringify({ impersonation: { banner: 'Sie sehen die App als {{name}}' } }));
  writeFileSync(path.join(i18nDir, 'src', 'banner.ts'), "const a = t('impersonation.banner');\nconst b = t('impersonation.typo');\nexport const bannerReady = true;\n");
  mkdirSync(path.join(apiDir, 'routes'), { recursive: true });
  writeFileSync(path.join(apiDir, 'main.py'), 'from fastapi import FastAPI\nfrom .routes import users\napp = FastAPI()\napp.include_router(users.router, prefix="/v3")\n');
  writeFileSync(path.join(apiDir, 'routes', '__init__.py'), '');
  writeFileSync(path.join(apiDir, 'routes', 'users.py'), 'from fastapi import APIRouter\nfrom pydantic import BaseModel, Field\nrouter = APIRouter(prefix="/users", tags=["users"])\n\nclass UserIn(BaseModel):\n    email: str = Field(description="Login e-mail.")\n\n@router.post("/", summary="Create user")\nasync def create_user(body: UserIn):\n    return 1\n');
  mkdirSync(path.join(gqlDir, 'src', 'generated'), { recursive: true });
  writeFileSync(path.join(gqlDir, 'schema.graphql'), 'type Market {\n  "Where the proposal ended up"\n  resultingMarketId: ID\n  title: String!\n}\n\ntype Query {\n  markets(limit: Int): [Market!]!\n}\n');
  writeFileSync(path.join(gqlDir, 'src', 'ops.ts'), "export const Q = graphql(`\n  query Markets($limit: Int) {\n    markets(limit: $limit) {\n      title\n      resultingMarketId\n    }\n  }\n`);\n");
  writeFileSync(path.join(gqlDir, 'src', 'generated', 'gen.ts'), 'export const D = graphql(`query Gen { markets { resultingMarketId } }`);\n');
  configFile = path.join(mkdtempSync(path.join(tmpdir(), 'crag-e2e-')), 'contract-rag.yaml');
  writeFileSync(configFile, `
database:
  url: ${url}
  schema: ${SCHEMA}
triage:
  enabled: false
sync:
  minIntervalMs: 0
search:
  tier1Limit: 2
services:
  - { name: py-fixture, root: ${path.join(repo, 'test/fixtures/py-service')} }
  - { name: cs-fixture, root: ${path.join(repo, 'test/fixtures/cs-service')} }
  - { name: live-fixture, root: ${liveDir} }
  - { name: docs-fixture, root: ${docsDir} }
  - { name: i18n-fixture, root: ${i18nDir} }
  - { name: gql-fixture, root: ${gqlDir} }
  - { name: api-fixture, root: ${apiDir} }
  - { name: fastapi-fixture, root: ${path.join(repo, 'test/fixtures/fastapi-app')} }
  - { name: flask-fixture, root: ${path.join(repo, 'test/fixtures/flask-app')} }
  - { name: django-fixture, root: ${path.join(repo, 'test/fixtures/django-app')} }
  - { name: node-fixture, root: ${path.join(repo, 'test/fixtures/node-graphql-app')} }
`);
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  execFileSync('yarn', ['--silent', 'index'], { cwd: repo, env, stdio: 'ignore' });
  client = new Client({ name: 'e2e', version: '0' });
  await client.connect(new StdioClientTransport({ command: 'yarn', args: ['--silent', 'start'], cwd: repo, env }));
});

after(async () => {
  await client?.close();
  if (dbUp) await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
});

const opts = { skip: !dbUp && 'PostgreSQL not reachable', timeout: 300_000 };

test('match_internal_utilities finds a contract and reports triage mode', opts, async () => {
  const r = await call('match_internal_utilities', { query: 'money format', service: 'cs-fixture' });
  assert.equal(r.triage, 'off');
  assert.equal(r.contracts[0].name, 'MoneyFormatter');
});

test('every tool is declared read-only and has a title', opts, async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...BUILTIN_TOOLS].sort()); // the list install-hooks allows
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true, t.name);
    assert.equal(t.annotations?.openWorldHint, false, t.name);
    assert.ok(t.title, t.name);
  }
});

test('find_symbol falls back to case-insensitive and prefix matches, with a hint', opts, async () => {
  const r = await call('find_symbol', { name: 'moneyformat' });
  assert.deepEqual(r.symbols.map((c: { name: string }) => c.name), ['MoneyFormatter']);
  assert.match(r.hint, /ignoring case/);
  const exact = await call('find_symbol', { name: 'MONEYFORMATTER' });
  assert.equal(exact.symbols[0].name, 'MoneyFormatter');
  assert.deepEqual(await call('find_symbol', { name: 'zzNothingLikeThis' }), []);
});

test('find_symbol returns exact matches as a JSON array', opts, async () => {
  const r = await call('find_symbol', { name: 'format_currency' });
  assert.deepEqual(r.map((c: { path: string }) => c.path), ['app/utils/money.py']);
  assert.deepEqual(await call('find_symbol', { name: 'does_not_exist' }), []);
});

test('list_file_exports lists every contract of a file', opts, async () => {
  const r = await call('list_file_exports', { service: 'cs-fixture', path: 'Domain/Repository.cs' });
  assert.deepEqual(r.map((c: { name: string }) => c.name).sort(), ['IRepository', 'Invoice', 'Repository', 'Status']);
});

test('list_file_exports accepts a src/ or ./ prefixed path and hints on an unknown file', opts, async () => {
  const names = (r: { name: string }[]) => r.map((c) => c.name).sort();
  const plain = await call('list_file_exports', { service: 'cs-fixture', path: 'Domain/Repository.cs' });
  assert.deepEqual(names(await call('list_file_exports', { service: 'cs-fixture', path: 'src/Domain/Repository.cs' })), names(plain));
  assert.deepEqual(names(await call('list_file_exports', { service: 'cs-fixture', path: './Domain/Repository.cs' })), names(plain));
  const missing = await call('list_file_exports', { service: 'cs-fixture', path: 'src/Nope/Repository.cs' });
  assert.deepEqual(missing.contracts, []);
  assert.match(missing.hint, /Repository\.cs/);
});

test('get_imports returns importers by default and dependencies on request', opts, async () => {
  const r = await call('get_imports', { service: 'cs-fixture', path: 'Helpers/MoneyFormatter.cs' });
  assert.deepEqual(r.files, ['Services/InvoiceService.cs']);
  assert.equal(r.direction, 'importers');
  const d = await call('get_imports', { service: 'cs-fixture', path: 'Services/InvoiceService.cs', direction: 'dependencies' });
  assert.deepEqual(d.files, ['Domain/Repository.cs', 'Helpers/MoneyFormatter.cs']);
});

test('find_symbol lists the first importers inline', opts, async () => {
  const r = await call('find_symbol', { name: 'MoneyFormatter' });
  assert.deepEqual(r[0].importers, ['Services/InvoiceService.cs']);
  assert.ok(!('description' in r[0]) || r[0].description); // empty descriptions are dropped
});

test('the server syncs the index itself before answering a tool call', opts, async () => {
  assert.equal((await call('find_symbol', { name: 'second_helper' })).length, 0);
  writeFileSync(path.join(liveDir, 'b.py'), 'def second_helper():\n    return 2\n');
  const r = await call('find_symbol', { name: 'second_helper' });
  assert.deepEqual(r.map((c: { service: string }) => c.service), ['live-fixture']);
});

test('a small service keeps its best match when a larger one outscores it', opts, async () => {
  // live-fixture has first_helper and second_helper, docs-fixture only z_helper; the limit is 2.
  const r = await call('match_internal_utilities', { query: 'helper' });
  assert.deepEqual(r.contracts.map((c: { name: string }) => c.name).sort(), ['first_helper', 'z_helper']);
  const scoped = await call('match_internal_utilities', { query: 'helper', service: 'live-fixture' });
  assert.deepEqual(scoped.contracts.map((c: { name: string }) => c.name).sort(), ['first_helper', 'second_helper']);
});

test('index --watch picks up a new file without a tool call', opts, async () => {
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'index', '--service=live-fixture', '--watch'], { cwd: repo, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  try {
    for (let i = 0; i < 100 && !log.includes('[watch] watching'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(log.includes('[watch] watching'), log);
    writeFileSync(path.join(liveDir, 'c.py'), 'def watched_helper():\n    return 4\n');
    let found = 0;
    for (let i = 0; i < 100 && !found; i++) {
      await new Promise((r) => setTimeout(r, 200));
      found = (await admin.query(`SELECT 1 FROM ${SCHEMA}.codebase_exports WHERE entity_name = 'watched_helper'`)).rowCount ?? 0;
    }
    assert.equal(found, 1, log);
  } finally {
    child.kill('SIGINT');
    await new Promise((r) => child.once('exit', r));
  }
});

test('list_services reports file and export counts per service', opts, async () => {
  const r = await call('list_services', {});
  const names = r.map((s: { service: string }) => s.service);
  assert.deepEqual(names, ['api-fixture', 'cs-fixture', 'django-fixture', 'docs-fixture', 'fastapi-fixture', 'flask-fixture', 'gql-fixture', 'i18n-fixture', 'live-fixture', 'node-fixture', 'py-fixture']);
  assert.ok(r.every((s: { files: number; exports: number }) => s.files > 0 && s.exports > 0));
});

test('find_file browses a service, optionally under a prefix', opts, async () => {
  const all = await call('find_file', { service: 'cs-fixture' });
  assert.deepEqual(all.map((f: { path: string }) => f.path), ['Domain/Repository.cs', 'Helpers/MoneyFormatter.cs', 'Services/InvoiceService.cs']);
  const repo = all.find((f: { path: string }) => f.path === 'Domain/Repository.cs');
  assert.equal(repo.exports, 4);
  const under = await call('find_file', { service: 'cs-fixture', prefix: 'Helpers/' });
  assert.deepEqual(under.map((f: { path: string }) => f.path), ['Helpers/MoneyFormatter.cs']);
  assert.deepEqual(await call('find_file', { service: 'cs-fixture', prefix: '%' }), []); // LIKE wildcards are literal
});

test('find_file matches part of a path, across services or in one', opts, async () => {
  const hits = await call('find_file', { query: 'money' });
  assert.deepEqual(hits.map((f: { path: string }) => f.path).sort(), ['Helpers/MoneyFormatter.cs', 'app/utils/money.py']);
  const one = await call('find_file', { query: 'money', service: 'py-fixture' });
  assert.deepEqual(one.map((f: { service: string }) => f.service), ['py-fixture']);
});

test('unknown service is an error listing valid names, not an empty result', opts, async () => {
  const res = await client.callTool({ name: 'get_imports', arguments: { service: 'no-such-repo', path: 'x.ts' } });
  assert.equal(res.isError, true);
  const text = (res.content as { text: string }[])[0].text;
  assert.match(text, /Unknown service "no-such-repo"/);
  assert.match(text, /cs-fixture/);
  for (const [name, args] of [['find_file', { prefix: 'x' }], ['get_imports', { path: 'x.ts', direction: 'dependencies' }], ['find_file', { query: 'xx' }]] as const) {
    const bad = await client.callTool({ name, arguments: { service: 'no-such-repo', ...args } });
    assert.equal(bad.isError, true, name);
  }
});

test('match_internal_utilities with type filters by kind, with and without a keyword', opts, async () => {
  const all = await call('match_internal_utilities', { type: 'abstract_class' });
  assert.ok(all.some((c: { name: string }) => c.name === 'Repository'));
  const keyed = await call('match_internal_utilities', { type: 'abstract_class', query: 'exporter', service: 'py-fixture' });
  assert.deepEqual(keyed.map((c: { name: string }) => c.name), ['Exporter']);
});

test('tools reject calls that cannot be answered', opts, async () => {
  for (const [name, args] of [
    ['match_internal_utilities', {}],
    ['find_file', {}],
    ['find_file', { prefix: 'Helpers/' }],
  ] as const) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  const badDirection = await client.callTool({ name: 'get_imports', arguments: { service: 'cs-fixture', path: 'x.cs', direction: 'sideways' } });
  assert.equal(badDirection.isError, true);
});

test('find_file with a query can also be narrowed by prefix', opts, async () => {
  assert.deepEqual((await call('find_file', { query: 'money', prefix: 'Helpers/' })).map((f: { path: string }) => f.path), ['Helpers/MoneyFormatter.cs']);
  assert.deepEqual(await call('find_file', { query: 'money', prefix: 'nowhere/' }), []);
});

test('results are compact JSON without null fields', opts, async () => {
  const res = await client.callTool({ name: 'find_symbol', arguments: { name: 'format_currency' } });
  const text = (res.content as { text: string }[])[0]!.text;
  assert.ok(!text.includes('\n  '), 'no indentation');
  assert.ok(!text.includes(':null'), 'no null fields');
  const imports = (await client.callTool({ name: 'get_imports', arguments: { service: 'py-fixture', path: 'app/utils/money.py' } })).content as { text: string }[];
  assert.ok(!imports[0]!.text.includes('\n'));
});

test('match_internal_utilities explains an empty result', opts, async () => {
  const r = await call('match_internal_utilities', { query: 'zzqxqx nothingmatches' });
  assert.deepEqual(r.contracts, []);
  assert.match(r.hint, /find_file/);
});

test('find_dead_code returns exports with zero or low usage', opts, async () => {
  const unused = await call('find_dead_code', { maxUsage: 0 });
  assert.ok(Array.isArray(unused));
  assert.ok(unused.every((c: { usedBy: number }) => c.usedBy === 0));
  
  const lowUsage = await call('find_dead_code', { maxUsage: 1, service: 'cs-fixture' });
  assert.ok(Array.isArray(lowUsage));
  assert.ok(lowUsage.every((c: { usedBy: number }) => c.usedBy <= 1));
});

test('search_documents supports keyword search across services and within one service', opts, async () => {
  const all = await call('search_documents', { query: 'authentication' });
  assert.deepEqual(all.results.map((r: { service: string }) => r.service).sort(), ['docs-fixture', 'live-fixture']);

  const terms = await call('search_documents', { query: 'auth login token' });
  assert.deepEqual(terms.results.map((r: { service: string }) => r.service).sort(), ['docs-fixture', 'live-fixture']);

  assert.ok(all.results.every((r: { snippet: string; content?: string }) => r.snippet.includes('<b>') && r.content === undefined)); // snippets, never full text

  const one = await call('search_documents', { query: 'authentication', service: 'live-fixture' });
  assert.deepEqual(one.results.map((r: { service: string }) => r.service), ['live-fixture']);
});

test('search_documents matches word prefixes, and any word when not all match', opts, async () => {
  const prefix = await call('search_documents', { query: 'authenti login' }); // "authenti" is no stem of "authentication"
  assert.deepEqual(prefix.results.map((r: { service: string }) => r.service).sort(), ['docs-fixture', 'live-fixture']);
  const anyWord = await call('search_documents', { query: 'authentication zzzunknownword' });
  assert.deepEqual(anyWord.results.map((r: { service: string }) => r.service).sort(), ['docs-fixture', 'live-fixture']);
  assert.deepEqual((await call('search_documents', { query: 'zzzunknownword' })).results, []);
  assert.deepEqual((await call('search_documents', { query: 'a !' })).results, []); // no usable words: no error
});

test('search_documents finds related word forms in both directions', opts, async () => {
  const paths = async (query: string) => (await call('search_documents', { query })).results.map((r: { path: string }) => r.path);
  assert.deepEqual(await paths('architecture'), ['docs/design.md']); // stem `architectur` vs stored `architect`
  assert.deepEqual(await paths('analysis'), ['docs/design.md']); // stem `analysi` vs stored `analyz`
  assert.deepEqual(await paths('architected'), ['docs/design.md']);
  assert.deepEqual(await paths('analyzing'), ['docs/design.md']);
});

test('resources: high-priority and per-service template', opts, async () => {
  const top = await client.readResource({ uri: 'codebase://exports/high-priority' });
  assert.ok(JSON.parse((top.contents[0] as { text: string }).text).length > 0);
  const svc = await client.readResource({ uri: 'codebase://exports/service/py-fixture' });
  const rows = JSON.parse((svc.contents[0] as { text: string }).text);
  assert.ok(rows.length > 0 && rows.every((c: { service: string }) => c.service === 'py-fixture'));
});

const readJson = async (uri: string) => JSON.parse(((await client.readResource({ uri })).contents[0] as { text: string }).text);

test('resource: dependency graph, all services and one service', opts, async () => {
  const all = await readJson('codebase://graph/dependencies');
  assert.ok(all.some((e: { service: string; from: string; to: string }) =>
    e.service === 'cs-fixture' && e.from === 'Services/InvoiceService.cs' && e.to === 'Helpers/MoneyFormatter.cs'));
  const py = await readJson('codebase://graph/dependencies/py-fixture');
  assert.deepEqual(py, [{ service: 'py-fixture', from: 'app/base.py', to: 'app/utils/money.py' }]);
});

test('resource: all exports pages with offset and limit', opts, async () => {
  const everything = await readJson('codebase://exports/all?offset=0&limit=500');
  assert.ok(everything.length >= 6);
  const page1 = await readJson('codebase://exports/all?offset=0&limit=2');
  const page2 = await readJson('codebase://exports/all?offset=2&limit=2');
  assert.equal(page1.length, 2);
  assert.deepEqual([...page1, ...page2], everything.slice(0, 4));
  assert.deepEqual(await readJson('codebase://exports/all?offset=100000&limit=5'), []);
  assert.ok((await readJson('codebase://exports/all')).length > 0); // no query string
});

test('PreToolUse nudge points Grep/Glob at the index only for indexed names', opts, async () => {
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  const run = (tool_name: string, pattern: string) =>
    execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hook', 'nudge'], { cwd: repo, env, input: JSON.stringify({ tool_name, tool_input: { pattern } }) }).toString();
  const sym = JSON.parse(run('Grep', 'MoneyFormatter'));
  assert.equal(sym.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(sym.hookSpecificOutput.additionalContext, /MoneyFormatter \[class\] cs-fixture:Helpers\/MoneyFormatter\.cs/);
  assert.match(JSON.parse(run('Glob', '**/Money*.cs')).hookSpecificOutput.additionalContext, /cs-fixture:Helpers\/MoneyFormatter\.cs/);
  assert.equal(run('Grep', 'NoSuchSymbolAnywhere'), '');
  assert.equal(run('Grep', 'foo.*bar\\('), '');
});

test('a shown nudge is counted as hook:nudge in the usage table', opts, async () => {
  const { rows } = await admin.query(`SELECT input FROM ${SCHEMA}.codebase_tool_usage WHERE tool_name = 'hook:nudge' ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.input), [{ tool: 'Grep', kind: 'symbol', term: 'MoneyFormatter' }, { tool: 'Glob', kind: 'file', term: 'Money' }]);
});

test('SessionStart hook summarizes the indexed services', opts, async () => {
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  const out = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hook', 'session'], { cwd: repo, env, input: '{}' }).toString());
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(out.hookSpecificOutput.additionalContext, /- cs-fixture: \d+ files, \d+ exports/);
  assert.equal(out.systemMessage, undefined);

  // A project whose installed skill differs from the template gets a notice for the user.
  const project = mkdtempSync(path.join(tmpdir(), 'crag-skill-'));
  mkdirSync(path.join(project, '.claude', 'skills', 'contract-rag'), { recursive: true });
  writeFileSync(path.join(project, '.claude', 'skills', 'contract-rag', 'SKILL.md'), 'old skill');
  const stale = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hook', 'session'], { cwd: repo, env, input: JSON.stringify({ cwd: project }) }).toString());
  assert.match(stale.systemMessage, /outdated/);
});

test('PostToolUse hook records contract-rag calls only', opts, async () => {
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  const run = (event: object) => execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hook', 'usage'], { cwd: repo, env, input: JSON.stringify(event) });
  run({ tool_name: 'mcp__contract-rag__find_symbol', tool_input: { name: 'x' }, tool_response: { content: 'abc' }, session_id: 's1' });
  run({ tool_name: 'Bash', tool_input: {}, tool_response: {} });
  run({ tool_name: 'mcp__contract-rag__find_symbol' });
  const { rows } = await admin.query(`SELECT tool_name, input, response_bytes FROM ${SCHEMA}.codebase_tool_usage WHERE tool_name <> 'hook:nudge' ORDER BY id`);
  assert.deepEqual(rows.map((r) => r.tool_name), ['find_symbol', 'find_symbol']);
  assert.deepEqual(rows[0].input, { name: 'x' });
  assert.ok(rows[0].response_bytes > 0);
  assert.equal(rows[1].response_bytes, null);
});

test('UserPromptSubmit hook injects matching contracts and stays silent otherwise', opts, async () => {
  const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
  const run = (prompt: string) =>
    execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'hook', 'context'], { cwd: repo, env, input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt }) }).toString();

  const out = JSON.parse(run('please change how the money formatter handles locale'));
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /MoneyFormatter \[class\] cs-fixture:Helpers\/MoneyFormatter\.cs/);

  assert.equal(run('what is the weather like in paris today'), '');
  assert.equal(run('/money format'), '');
  assert.equal(run('money'), ''); // shorter than minPromptChars
});

test('string inputs with a NUL byte are rejected before reaching PostgreSQL', opts, async () => {
  const cases: [string, Record<string, unknown>][] = [
    ['find_file', { query: 'a\0b' }],
    ['find_file', { service: 'cs-fixture', prefix: 'a\0' }],
    ['find_symbol', { name: 'a\0b' }],
    ['match_internal_utilities', { query: 'money\0format' }],
    ['search_documents', { query: 'auth\0login' }],
  ];
  for (const [name, args] of cases) {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    assert.ok(res.isError, `${name} should fail`);
    assert.match(text, /NUL/, name);
    assert.doesNotMatch(text, /invalid byte sequence/, name);
  }
  await assert.rejects(client.readResource({ uri: 'codebase://exports/service/a%00b' }), /Invalid service name/);
});

test('find_text finds a key or a visible text with every language and its usages', opts, async () => {
  const byKey = await call('find_text', { query: 'impersonation.banner', service: 'i18n-fixture' });
  assert.equal(byKey.translations[0].key, 'impersonation.banner');
  assert.equal(byKey.translations[0].values.de, 'Sie sehen die App als {{name}}');
  assert.deepEqual(byKey.translations[0].usedIn, [{ path: 'src/banner.ts', line: 1 }]);
  assert.deepEqual(byKey.unresolved.map((u: { key: string }) => u.key), []);

  const byText = await call('find_text', { query: 'back to my account' });
  assert.equal(byText.translations[0].key, 'impersonation.exit');
  assert.deepEqual(byText.translations[0].missingIn, ['de']);

  const typo = await call('find_text', { query: 'impersonation.typo' });
  assert.deepEqual(typo.translations, []);
  assert.deepEqual(typo.unresolved[0].usedIn, [{ path: 'src/banner.ts', line: 2 }]);
});

test('find_text follows a changed locale file and a changed source file', opts, async () => {
  writeFileSync(path.join(i18nDir, 'src', 'locales', 'de.json'), JSON.stringify({ impersonation: { banner: 'Neu {{name}}', exit: 'Zurück' } }));
  writeFileSync(path.join(i18nDir, 'src', 'banner.ts'), "const a = t('impersonation.banner');\nconst c = t(`impersonation.${x}`);\nexport const bannerReady = true;\n");
  const r = await call('find_text', { query: 'impersonation.exit', service: 'i18n-fixture' });
  assert.equal(r.translations[0].values.de, 'Zurück');
  assert.deepEqual(r.translations[0].missingIn, []);
  assert.deepEqual(r.translations[0].usedIn, [{ path: 'src/banner.ts', line: 2, dynamic: true }]);
  assert.deepEqual((await call('find_text', { query: 'impersonation.typo' })).unresolved, []);
});

test('find_graphql returns the schema definition and the operations selecting a field', opts, async () => {
  const r = await call('find_graphql', { name: 'resultingMarketId', service: 'gql-fixture' });
  assert.equal(r.definitions[0].parent, 'Market');
  assert.equal(r.definitions[0].type, 'ID');
  assert.equal(r.definitions[0].description, 'Where the proposal ended up');
  assert.deepEqual(r.usedIn.map((u: { path: string; line: number; operation: string; fieldPath: string }) => [u.path, u.line, u.operation, u.fieldPath]), [['src/ops.ts', 5, 'Markets', 'markets']]);
  const v = await call('find_graphql', { name: 'limit' });
  assert.ok(v.usedIn.some((u: { kind: string; type: string }) => u.kind === 'variable' && u.type === 'Int'));
  const t = await call('find_graphql', { name: 'Market' });
  assert.deepEqual(t.fields.map((f: { name: string }) => f.name), ['resultingMarketId', 'title']);
});

test('the Node.js GraphQL demo project is indexed: symbols, importers, unused exports and schema', opts, async () => {
  const service = 'node-fixture';
  const borrow = (await call('find_symbol', { name: 'borrowBook', service }))[0];
  assert.equal(borrow.path, 'src/loans/service.ts');
  assert.match(borrow.signature, /rules: LoanRules, memberId: number, bookId: number\): Promise<Loan>/);

  const importers = await call('get_imports', { path: 'src/errors.ts', service });
  assert.match(JSON.stringify(importers), /src\/loans\/service\.ts/);
  assert.match(JSON.stringify(importers), /src\/plugins\/graphql\.ts/);

  const gql = await call('find_graphql', { name: 'availableCopies', service });
  assert.deepEqual(gql.definitions.map((d: { parent: string; type: string; path: string }) => [d.parent, d.type, d.path]), [['Book', 'Int!', 'schema.graphql']]);
  const mutation = await call('find_graphql', { name: 'Mutation.borrowBook', service });
  assert.equal(mutation.definitions[0].type, '(bookId: ID!): Loan!');
  assert.deepEqual(mutation.implementedIn.map((i: { name: string; path: string }) => [i.name, i.path]), [['Mutation.borrowBook', 'src/graphql/types/loan.ts']]);
  assert.equal((await call('find_graphql', { name: 'Loan', service })).implementedIn[0].path, 'src/graphql/types/loan.ts');

  const dead = await call('find_dead_code', { maxUsage: 0, service });
  // Usage counts per file: the unused `extendLoan` shares one with functions that are imported, so it is not listed.
  assert.deepEqual(dead.map((d: { path: string }) => d.path).sort(), ['drizzle.config.ts', 'vitest.config.ts']);
  const files = (await call('find_file', { service })).map((f: { path: string }) => f.path);
  assert.ok(files.includes('src/graphql/types/loan.ts'));
  assert.ok(!files.includes('test/app.test.ts'));
});

test('find_graphql finds a Pothos resolver whose type comes from another file, directly or through a re-export', opts, async () => {
  const dir = path.join(gqlDir, 'src', 'code');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'run.ts'), "export const Run = builder.objectRef<Row>('ReconciliationRun');\n");
  writeFileSync(path.join(dir, 'index.ts'), "export * from './run.js';\n");
  writeFileSync(path.join(dir, 'relations.ts'), "import { Run as R } from './run.js';\nbuilder.objectFields(R, (t) => ({ startedBy: t.int({}) }));\n");
  writeFileSync(path.join(dir, 'more.ts'), "import { Run } from './index.js';\nbuilder.objectFields(Run, (t) => ({ finishedBy: t.int({}) }));\n");
  const names = async (name: string) => (await call('find_graphql', { name, service: 'gql-fixture' })).implementedIn.map((i: { name: string; path: string; line: number }) => [i.name, i.path, i.line]);
  assert.deepEqual(await names('ReconciliationRun.startedBy'), [['ReconciliationRun.startedBy', 'src/code/relations.ts', 2]]);
  assert.deepEqual(await names('finishedBy'), [['ReconciliationRun.finishedBy', 'src/code/more.ts', 2]]);

  // Only the file with the ref changes; the fields that extend the type follow.
  writeFileSync(path.join(dir, 'run.ts'), "export const Run = builder.objectRef<Row>('AuditRun');\n// renamed\n");
  assert.deepEqual(await names('startedBy'), [['AuditRun.startedBy', 'src/code/relations.ts', 2]]);
});

test('find_endpoint serves the indexed FastAPI demo project', opts, async () => {
  const r = await call('find_endpoint', { query: 'POST /api/v1/items/', service: 'fastapi-fixture' });
  assert.equal(r.endpoints[0].handler, 'create_item');
  assert.deepEqual(r.endpoints[0].requestModel.fields.map((f: { name: string }) => f.name), ['price', 'tags', 'note']);
  const lost = await call('find_endpoint', { query: '/orphan/lost', service: 'fastapi-fixture' });
  assert.equal(lost.endpoints[0].mounted, false);
});

test('find_endpoint covers Flask and Django', opts, async () => {
  const flask = await call('find_endpoint', { query: '/auth/users/<int:user_id>', service: 'flask-fixture' });
  assert.deepEqual(flask.endpoints.map((e: any) => [e.method, e.route, e.handler]), [['GET', '/auth/users/{user_id}', 'user']]);
  const any = await call('find_endpoint', { query: 'POST /{page_slug}-{page_id}/history/', service: 'django-fixture' });
  assert.deepEqual(any.endpoints.map((e: any) => [e.method, e.handler]), [['ANY', 'history']]);
  const create = await call('find_endpoint', { query: 'POST /api/v1/posts/', service: 'django-fixture' });
  assert.equal(create.endpoints[0].requestModel.name, 'PostSerializer');
});

test('find_endpoint resolves the full path, parameters and request model', opts, async () => {
  const r = await call('find_endpoint', { query: 'POST /v3/users', service: 'api-fixture' });
  assert.equal(r.endpoints[0].route, '/v3/users/');
  assert.equal(r.endpoints[0].path, 'routes/users.py');
  assert.equal(r.endpoints[0].requestModel.fields[0].name, 'email');
  const byField = await call('find_endpoint', { query: 'email', service: 'api-fixture' });
  assert.equal(byField.endpoints[0].handler, 'create_user');
  assert.deepEqual((await call('find_endpoint', { query: '/nothing/here' })).endpoints, []);
});
