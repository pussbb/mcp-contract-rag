import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { definitionOf } from '../src/parser/definition.js';

// `contract-rag enrich` in process, against a real index and a fake model.
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const SCHEMA = 'contract_rag_enrich_test';
const admin = new pg.Pool({ connectionString: url, max: 1 });
const dbUp = await admin.query('SELECT 1').then(() => true, () => false);
const opts = { skip: !dbUp && 'PostgreSQL not reachable', timeout: 60_000 };
const dir = mkdtempSync(path.join(tmpdir(), 'crag-enrich-'));
const write = (file: string, text: string) => writeFileSync(path.join(dir, 'src', file), text);

let asked: string[] = [];
let down = false;
const model = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const input = JSON.parse(raw).messages[1].content as string;
    asked.push(input);
    if (down) res.writeHead(500).end('down');
    else res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ description: input.includes('calc') ? 'Converts money between currencies.' : 'Does something else.' }) } }] }));
  });
});

const CALC = 'export function calc(a: number, r: number) {\n  const x = a * r;\n  const y = Math.round(x);\n  return y;\n}\n';
const OTHER = '/** Real comment. */\nexport function documented() {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}\nexport const tiny = () => 1;\n';
let pool: pg.Pool;
let mod: { config: any; enrich: (...args: string[]) => Promise<void>; sync: () => Promise<unknown>; search: (q: string) => Promise<any[]>; ensureSchema: (p: pg.Pool) => Promise<void> };
const generated = async () => Object.fromEntries((await admin.query(`SELECT entity_name, generated_description FROM ${SCHEMA}.codebase_exports ORDER BY 1`)).rows.map((r) => [r.entity_name, r.generated_description]));

before(async () => {
  if (!dbUp) return;
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  mkdirSync(path.join(dir, 'src'));
  write('calc.ts', CALC);
  write('other.ts', OTHER);
  writeFileSync(path.join(dir, 'contract-rag.yaml'), `
database: { url: "${url}", schema: ${SCHEMA} }
llm: { url: "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1", model: fake }
services: [{ name: app, root: src }]
`);
  process.env.CONTRACT_RAG_CONFIG = path.join(dir, 'contract-rag.yaml');
  const { config } = await import('../src/config.js');
  const db = await import('../src/db/index.js');
  const { syncAll } = await import('../src/parser/indexer.js');
  const { runEnrichCli } = await import('../src/enrich/index.js');
  pool = db.createPool();
  mod = { config, enrich: (...args) => runEnrichCli(args), sync: () => syncAll({ pool }), search: (q) => db.searchExports(pool, q, 5), ensureSchema: db.ensureSchema };
});

after(async () => {
  model.close();
  await pool?.end();
  if (dbUp) await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

test('definitionOf takes the whole definition and nothing after it', () => {
  assert.equal(definitionOf(`const z = 1;\n${CALC}export const next = 2;\n`, 'calc'), CALC.trim());
  assert.equal(definitionOf('async def f(\n    a,\n) -> int:\n    x = 1\n\n    return x\n\ndef g():\n    pass\n', 'f'), 'async def f(\n    a,\n) -> int:\n    x = 1\n\n    return x');
  assert.equal(definitionOf('public static class Money\n{\n    int a;\n}\nclass B\n{\n}\n', 'Money'), 'public static class Money\n{\n    int a;\n}');
  assert.equal(definitionOf(CALC, 'cal'), null);
});

test('source is not sent to another machine unless that is allowed', opts, async () => {
  const { isLocal } = await import('../src/enrich/index.js');
  assert.deepEqual(['http://localhost:1/v1', 'http://127.0.0.1/v1', 'http://[::1]:1/v1'].map(isLocal), [true, true, true]);
  assert.deepEqual(['https://integrate.api.nvidia.com/v1', 'http://localhost.evil.com/v1', 'http://192.168.1.5/v1'].map(isLocal), [false, false, false]);
  const local = mod.config.llm.url;
  mod.config.llm.url = 'https://example.invalid/v1';
  await mod.enrich();
  mod.config.llm.url = local;
  assert.equal(process.exitCode, 1);
  process.exitCode = undefined; // expected here, not a failure of this test file
  assert.deepEqual(await generated(), { calc: null, documented: null, tiny: null });
});

test('describes only undocumented exports with a body, and search finds them, marked as generated', opts, async () => {
  assert.ok(!(await mod.search('money currencies')).length);
  await mod.enrich('--dry-run');
  assert.equal(asked.length, 0);
  await mod.enrich();
  assert.equal(asked.length, 1);
  assert.deepEqual(await generated(), { calc: 'Converts money between currencies.', documented: null, tiny: null });
  const [hit] = await mod.search('money currencies');
  const { toManifest } = await import('../src/server/resources.js');
  const manifest = toManifest(hit) as Record<string, unknown>;
  assert.deepEqual([manifest.name, manifest.generatedDescription, manifest.description], ['calc', 'Converts money between currencies.', undefined]);
  await mod.enrich();
  assert.equal(asked.length, 1, 'nothing left to do');
});

test('a re-index keeps the description while the code is the same, and drops it when it changed', opts, async () => {
  write('calc.ts', `const above = 1;\n${CALC}`);
  await mod.sync();
  assert.equal((await generated()).calc, 'Converts money between currencies.');
  write('calc.ts', CALC.replace('a * r', 'a / r'));
  await mod.sync();
  assert.equal((await generated()).calc, null);
  write('calc.ts', `/** By hand. */\n${CALC}`);
  await mod.sync();
  assert.equal((await generated()).calc, null, 'a real comment wins');
  write('calc.ts', CALC);
  await mod.sync();
  assert.equal((await generated()).calc, 'Converts money between currencies.');
});

test('--clear removes everything, and a model that is down stops the run', opts, async () => {
  await mod.enrich('--clear');
  assert.equal((await generated()).calc, null);
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${SCHEMA}.codebase_generated_descriptions`)).rows[0].n, 0);
  write('many.ts', Array.from({ length: 30 }, (_, i) => CALC.replace('calc', `calc${i}`)).join('\n'));
  down = true;
  asked = [];
  await mod.enrich();
  down = false;
  assert.equal(process.exitCode, 1);
  process.exitCode = undefined; // expected here, not a failure of this test file
  assert.ok(asked.length < 20, `${asked.length} requests`);
});

test('an index of the previous version is upgraded in place', opts, async () => {
  await admin.query(`SET search_path = ${SCHEMA}`);
  await admin.query(`ALTER TABLE codebase_exports DROP COLUMN search_tsv, DROP COLUMN generated_description;
    ALTER TABLE codebase_exports ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(description, ''))) STORED;
    DROP TABLE codebase_generated_descriptions; UPDATE codebase_meta SET value = '13' WHERE key = 'schema_version'`);
  await mod.ensureSchema(pool);
  await mod.enrich('--limit=3');
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM codebase_exports WHERE search_tsv @@ to_tsquery('simple', 'currencies')`)).rows[0].n, 3);
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = $1 AND indexname = 'idx_exports_search_tsv'`, [SCHEMA])).rows[0].n, 1);
});
