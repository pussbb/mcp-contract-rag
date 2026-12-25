import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import pg from 'pg';

// Plugins, checks, databases and sync robustness against a real server, in a schema of its own.
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const SCHEMA = 'contract_rag_plugins_test';
const repo = path.resolve(import.meta.dirname, '..');
const admin = new pg.Pool({ connectionString: url, max: 1 });
const dbUp = await admin.query('SELECT 1').then(() => true, () => false);
const opts = { skip: !dbUp && 'PostgreSQL not reachable', timeout: 60_000 };

const dir = mkdtempSync(path.join(tmpdir(), 'crag-plugins-'));
const configFile = path.join(dir, 'contract-rag.yaml');
const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
const cliArgs = ['--import', 'tsx', 'src/cli.ts'];
const cli = (...args: string[]) => spawnSync(process.execPath, [...cliArgs, ...args], { cwd: repo, env, encoding: 'utf8' });
const writeConfig = (extra = '') => writeFileSync(configFile, `
database: { url: "${url}", schema: ${SCHEMA} }
triage: { enabled: false }
sync: { minIntervalMs: 0 }
services:
  - { name: app, root: src }
checks:
  waitMs: 1500
  commands:
    - { name: good, command: [node, -e, "console.log('all fine')"], description: always passes }
    - { name: bad, command: "echo 'not ok 1 - broken'; exit 2" }
    - { name: slow, command: [node, -e, "setTimeout(() => {}, 3000)"] }
databases:
  - name: main
    url: "${url}"
    allowSql: true
    maxRows: 3
    queries:
      - { name: files_of, sql: "SELECT file_path FROM ${SCHEMA}.codebase_files WHERE service_name = $1", params: [service] }
  - { name: locked, url: "${url}" }
plugins:
  - { path: ./plugins/example.mjs, options: { limit: 1 } }
  - { path: ./plugins/broken.mjs }
${extra}`);

let client: Client;
const raw = async (name: string, args: Record<string, unknown> = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { isError: res.isError, text: (res.content as { text: string }[])[0]!.text };
};
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const { isError, text } = await raw(name, args);
  assert.ok(!isError, text);
  return JSON.parse(text);
};
const exportsOf = async (file: string) =>
  (await admin.query(`SELECT entity_name FROM ${SCHEMA}.codebase_exports WHERE file_path = $1 ORDER BY 1`, [file])).rows.map((r) => r.entity_name);

before(async () => {
  if (!dbUp) return;
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  mkdirSync(path.join(dir, 'src', 'docs'), { recursive: true });
  mkdirSync(path.join(dir, 'plugins'));
  writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const one = 1;\nexport const two = 2;\n');
  writeFileSync(path.join(dir, 'src', 'helper.py'), 'def py_helper():\n    return 1\n');
  writeFileSync(path.join(dir, 'src', 'main.py'), 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/ping")\ndef ping():\n    return 1\n');
  writeFileSync(path.join(dir, 'src', 'docs', 'guide.md'), 'How to deploy the application.');
  copyFileSync(path.join(repo, 'templates', 'plugin', 'example.mjs'), path.join(dir, 'plugins', 'example.mjs'));
  writeFileSync(path.join(dir, 'plugins', 'broken.mjs'), 'export default () => { throw new Error("boom"); };\n');
  writeConfig();
  execFileSync(process.execPath, [...cliArgs, 'index'], { cwd: repo, env, stdio: 'ignore' });
  client = new Client({ name: 'plugins-e2e', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...cliArgs, 'serve'], cwd: repo, env, stderr: 'ignore' }));
});

after(async () => {
  await client?.close();
  if (dbUp) await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

test('stdio speaks the 2026-07-28 protocol, and a broken plugin does not stop the server', opts, async () => {
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  const { tools } = await client.listTools();
  const readOnly = new Map(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
  assert.equal(readOnly.get('largest_modules'), true);
  assert.equal(readOnly.get('run_check'), false);
  assert.equal(readOnly.get('check_results'), true);
  assert.ok(readOnly.has('find_symbol'));
  assert.match(client.getInstructions() ?? '', /check_results/);
});

test('a plugin tool queries the index with its options', opts, async () => {
  assert.deepEqual(await call('largest_modules', { service: 'app' }), [{ service: 'app', path: 'a.ts', exports: 2 }]);
});

test('checks run by name, keep their result, and become outdated when code changes', opts, async () => {
  assert.equal((await call('check_results', { name: 'good' }))[0].status, 'never run');
  assert.equal((await call('run_check', { name: 'good' })).status, 'passed');
  const bad = await call('run_check', { name: 'bad' });
  assert.deepEqual([bad.status, bad.exitCode, bad.failures], ['failed', 2, ['not ok 1 - broken']]);

  const last = await call('check_results', { name: 'bad' });
  assert.equal(last[0].outdated, false);
  assert.match(last[0].output, /broken/);
  writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const three = 3;\n');
  assert.equal((await call('check_results', { name: 'bad' }))[0].outdated, true);
  assert.equal((await raw('run_check', { name: 'rm -rf /' })).isError, true); // only configured names
});

test('a long check answers running and is picked up later', opts, async () => {
  assert.equal((await call('run_check', { name: 'slow' })).status, 'running');
  let status = 'running';
  for (let i = 0; i < 50 && status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 200));
    status = (await call('check_results', { name: 'slow' }))[0].status;
  }
  assert.equal(status, 'passed');
});

test('databases: schema, saved queries and free SQL, all read-only', opts, async () => {
  const schema = await call('db_schema', { database: 'main', table: `${SCHEMA}.codebase_files` });
  assert.ok(schema.tables[0].columns.includes('service_name text not null'));
  const saved = await call('db_query', { database: 'main', query: 'files_of', params: ['app'] });
  assert.ok(saved.rows.some((r: { file_path: string }) => r.file_path === 'a.ts'));
  const capped = await call('db_query', { database: 'main', sql: 'SELECT generate_series(1, 10) AS n' });
  assert.deepEqual([capped.rowCount, capped.truncated], [3, true]);

  const refused: [string, Record<string, unknown>][] = [
    ['write inside WITH', { sql: `WITH d AS (DELETE FROM ${SCHEMA}.codebase_files RETURNING 1) SELECT * FROM d` }],
    ['two statements', { sql: `SELECT 1; DELETE FROM ${SCHEMA}.codebase_files` }],
    ['COPY', { sql: "COPY (SELECT 1) TO PROGRAM 'true'" }],
    ['free SQL not enabled', { database: 'locked', sql: 'SELECT 1' }],
    ['unknown saved query', { query: 'nope' }],
    ['missing params', { query: 'files_of' }],
  ];
  for (const [label, args] of refused) assert.equal((await raw('db_query', { database: 'main', ...args })).isError, true, label);
  assert.ok((await exportsOf('a.ts')).length > 0, 'nothing was deleted');
});

test('CLI: check exits 1 on a failure, plugins reports the broken one', opts, async () => {
  const good = cli('check', 'good');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /PASSED\s+good/);
  assert.equal(cli('check', 'bad').status, 1);
  const plugins = cli('plugins');
  assert.equal(plugins.status, 1);
  assert.match(plugins.stdout, /FAILED\s+\.\/plugins\/broken\.mjs: boom/);
  assert.match(plugins.stdout, /largest_modules \(read-only\)/);
});

test('a failing extractor keeps the indexed exports and recovers without another edit', opts, async () => {
  await client.close(); // its own sync would race with the runs below
  const endpoints = async () => (await admin.query(`SELECT route FROM ${SCHEMA}.codebase_api_endpoints`)).rows.map((r) => r.route);
  assert.deepEqual(await endpoints(), ['/ping']);
  writeFileSync(path.join(dir, 'src', 'helper.py'), 'def renamed_helper():\n    return 1\n');
  await admin.query(`DELETE FROM ${SCHEMA}.codebase_meta WHERE key = 'api_scan:app'`); // forces a full endpoint rescan
  writeConfig('languages: { python: { command: /nonexistent/python } }\n');
  assert.equal(cli('index').status, 0);
  assert.deepEqual(await exportsOf('helper.py'), ['py_helper']);
  assert.deepEqual(await endpoints(), ['/ping']);
  writeConfig();
  assert.equal(cli('index').status, 0);
  assert.deepEqual(await exportsOf('helper.py'), ['renamed_helper']);
});

test('docs: an edit is picked up, and index --reset removes them', opts, async () => {
  const docs = async () => (await admin.query(`SELECT content FROM ${SCHEMA}.codebase_docs WHERE service_name = 'app'`)).rows.map((r) => r.content);
  writeFileSync(path.join(dir, 'src', 'docs', 'guide.md'), 'Rewritten guide.');
  assert.equal(cli('index').status, 0);
  assert.deepEqual(await docs(), ['Rewritten guide.']);
  assert.equal(cli('index', '--reset', '--service=app').status, 0);
  assert.deepEqual(await docs(), []);
});
