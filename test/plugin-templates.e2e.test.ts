import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import type { Plugin } from '../src/plugins/types.js';

// The plugins in templates/plugin, loaded in process against a real index and a fake model.
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const SCHEMA = 'contract_rag_templates_test';
const STORE = `${SCHEMA}_plugin_unused_code`;
const templates = path.resolve(import.meta.dirname, '..', 'templates', 'plugin');
const admin = new pg.Pool({ connectionString: url, max: 1 });
const dbUp = await admin.query('SELECT 1').then(() => true, () => false);
const opts = { skip: !dbUp && 'PostgreSQL not reachable', timeout: 60_000 };

const dir = mkdtempSync(path.join(tmpdir(), 'crag-templates-'));
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

let modelAnswer: string | undefined;
let modelInput: { id: number; message: string }[] = [];
const model = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    modelInput = JSON.parse(JSON.parse(raw).messages[1].content);
    if (modelAnswer === undefined) res.writeHead(500).end('model crashed');
    else res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: modelAnswer } }] }));
  });
});

let pool: pg.Pool;
let plugins: Plugin[] = [];
let sync: () => Promise<unknown>;
const failed: string[] = [];
const run = (tool: string, args: Record<string, unknown> = {}): Promise<any> => {
  const found = plugins.flatMap((p) => p.tools).find((t) => t.name === tool);
  assert.ok(found, `${tool} is loaded (${failed.join('; ')})`);
  return Promise.resolve(found.run(found.inputSchema!.parse(args), {}));
};
const dropSchemas = () => admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; DROP SCHEMA IF EXISTS ${STORE} CASCADE`);

before(async () => {
  if (!dbUp) return;
  await dropSchemas();
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  write('src/util.ts', [
    'export const used = 1;',
    'export const forgotten = 2;', // in an imported file: find_dead_code cannot see it
    'export const onlyHere = 3;',
    'export const twice = onlyHere + onlyHere;',
    'export const tested = 4;',
    'const listed = 5;',
    'export { listed };',
  ].join('\n'));
  write('src/barrel.ts', "export { used, forgotten } from './util';\n");
  write('src/Page.ts', 'export default function Page() { return 1; }\n');
  write('src/main.ts', "import { used, twice } from './util';\nimport Home from './Page';\nconsole.log(used, twice, Home);\n");
  write('src/util.test.ts', "import { tested } from './util';\ntested;\n");
  write('src/tasks.py', 'from celery import shared_task\n\n@shared_task(\n    bind=True,\n)\ndef nightly_job(self):\n    pass\n\n@dataclass\nclass Leftover:\n    x: int\n\ndef old_helper():\n    pass\n');
  write('app.log', [
    '2026-01-01T10:00:00Z ERROR user 17 not found',
    '2026-01-01T10:00:01Z INFO started',
    '2026-01-01T10:00:02Z ERROR user 42 not found',
    '2026-01-01T10:00:03Z FATAL connection refused 10.0.0.1',
    '2026-01-01T10:00:04Z ERROR account 9 missing',
  ].join('\n'));
  write('contract-rag.yaml', `
database: { url: "${url}", schema: ${SCHEMA} }
triage: { enabled: false, url: "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1" }
embeddings: { enabled: false }
services: [{ name: app, root: src }]
databases: [{ name: main, url: "${url}" }]
plugins:
  - { path: "${templates}/summarize-errors.mjs", options: { file: app.log } }
  - { path: "${templates}/unused-code.mjs", options: { report: report.md } }
  - { path: ./db.mjs }
`);
  write('db.mjs', `export default ({ z, queryDatabase, store }) => ({ name: 'db', tools: [
    { name: 'ask_db', description: 'd', inputSchema: z.object({ name: z.string(), sql: z.string() }), run: async ({ name, sql }) => (await queryDatabase(name, sql)).rows },
    { name: 'no_store', description: 'd', inputSchema: z.object({}), run: () => store.query('SELECT 1') },
  ] });\n`);
  process.env.CONTRACT_RAG_CONFIG = path.join(dir, 'contract-rag.yaml');
  const { createPool, ensureSchema } = await import('../src/db/index.js');
  const { syncAll } = await import('../src/parser/indexer.js');
  const { loadPlugins } = await import('../src/plugins/loader.js');
  pool = createPool();
  await ensureSchema(pool);
  sync = () => syncAll({ pool });
  await sync();
  plugins = await loadPlugins(pool, (file, err) => failed.push(`${file}: ${(err as Error).message}`));
});

after(async () => {
  model.close();
  await Promise.all(plugins.map((p) => p.close?.()));
  await pool?.end();
  if (dbUp) await dropSchemas();
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

test('summarize_errors groups with the model and counts itself', opts, async () => {
  modelAnswer = JSON.stringify({ groups: [{ cause: 'unknown ids', ids: [0, 2, 2, 99] }, { cause: 'made up', ids: [55] }] });
  const out = await run('summarize_errors');
  assert.deepEqual(modelInput.map((m) => m.message), ['<time> ERROR user <n> not found', '<time> FATAL connection refused <n>.<n>.<n>.<n>', '<time> ERROR account <n> missing']);
  assert.deepEqual([out.total, out.distinct], [4, 3]);
  assert.deepEqual(out.groups, [{ cause: 'unknown ids', count: 3, distinct: 2, example: '2026-01-01T10:00:00Z ERROR user 17 not found' }]);
  assert.equal(out.ungrouped.count, 1);
  assert.equal((await run('summarize_errors', { contains: 'nothing like it' })).total, 0);
});

test('summarize_errors returns the counted messages when the model fails', opts, async () => {
  modelAnswer = undefined;
  const out = await run('summarize_errors');
  assert.equal(out.grouped, false);
  assert.deepEqual(out.messages[0], { count: 2, example: '2026-01-01T10:00:00Z ERROR user 17 not found' });
});

test('unused_code finds unused exports in imported files and skips framework entries', opts, async () => {
  const names = async (kind: string) => (await run('unused_code', { kind })).items.map((i: { name: string }) => i.name);
  assert.deepEqual(await names('unused'), ['Leftover', 'old_helper', 'forgotten', 'listed']);
  assert.deepEqual(await names('testsOnly'), ['tested']);
  assert.deepEqual(await names('internal'), ['onlyHere']);
});

test('unused_code_report migrates its own schema, keeps history and marks resolved findings', opts, async () => {
  const [first] = await Promise.all([run('unused_code_report')]);
  assert.deepEqual([first.newSinceLastRun, first.resolvedSinceLastRun], [6, 0]);
  write('src/tasks.py', 'def old_helper():\n    pass\n');
  await sync();
  const second = await run('unused_code_report');
  assert.deepEqual([second.newSinceLastRun, second.resolvedSinceLastRun], [0, 1]);
  const report = readFileSync(path.join(dir, 'report.md'), 'utf8');
  assert.match(report, /- \[ \] `forgotten` \(const\), since \d{4}-\d\d-\d\d/);
  assert.doesNotMatch(report, /Leftover/);
  assert.equal(report.match(/^\| \d{4}-/gm)?.length, 2);
  const { rows } = await admin.query(`SELECT name FROM ${STORE}.findings WHERE resolved_at IS NOT NULL`);
  assert.deepEqual(rows, [{ name: 'Leftover' }]);
});

test('queryDatabase reads configured databases only, and store needs migrations', opts, async () => {
  assert.deepEqual(await run('ask_db', { name: 'main', sql: 'SELECT 1 AS n' }), [{ n: 1 }]);
  await assert.rejects(run('ask_db', { name: 'main', sql: 'DELETE FROM x' }), /Only a single SELECT/);
  await assert.rejects(run('ask_db', { name: 'nope', sql: 'SELECT 1' }), /Unknown database "nope"/);
  await assert.rejects(run('no_store'), /needs `migrations`/);
});

test('plugin store: migrations run once, in order, all or none', opts, async () => {
  const { openPluginStore } = await import('../src/db/index.js');
  const open = (...migrations: string[]) => openPluginStore(pool, 'x', migrations, STORE + '_x');
  const one = 'CREATE TABLE t (a INT)';
  const two = 'ALTER TABLE t ADD COLUMN b INT DEFAULT 7';
  try {
    const stores = [open(one), open(one), open(one)];
    await Promise.all(stores.map((s, i) => s.query('INSERT INTO t VALUES ($1)', [i]))); // three servers starting together
    await assert.rejects(open(one, two, 'CREATE TABLE broken (').query('SELECT 1'), /migration 3 .* failed/);
    assert.deepEqual(await open(one).query('SELECT * FROM t WHERE a = 0'), [{ a: 0 }]); // migration 2 was rolled back too
    assert.deepEqual(await open(one, two).query('SELECT * FROM t WHERE a = 0'), [{ a: 0, b: 7 }]);
    await assert.rejects(open(`${one} -- edited`, two).query('SELECT 1'), /migration 1 changed/);
    await assert.rejects(open(one).query('SELECT 1'), /older version/);
    await assert.rejects(open(one, two).query('DELETE FROM codebase_files'), /does not exist/); // the index is out of reach
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${STORE}_x CASCADE`);
  }
});
