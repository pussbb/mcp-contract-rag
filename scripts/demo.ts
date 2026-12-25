/**
 * `yarn demo`: indexes the test fixtures into a throwaway schema, asks the real MCP server a few questions over
 * stdio, prints the answers and drops the schema again. Needs `yarn db:up`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const SCHEMA = 'contract_rag_demo';
const repo = path.resolve(import.meta.dirname, '..');
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const dir = mkdtempSync(path.join(tmpdir(), 'crag-demo-'));
const configFile = path.join(dir, 'contract-rag.yaml');
const q = JSON.stringify; // YAML accepts JSON strings
writeFileSync(configFile, `
database: { url: ${q(url)}, schema: ${SCHEMA} }
triage: { enabled: false }
services:
  - { name: python-app, root: ${q(path.join(repo, 'test/fixtures/py-service'))} }
  - { name: contract-rag, root: ${q(path.join(repo, 'src'))}, docsDirs: [${q(path.join(repo, 'docs'))}] }
checks:
  commands:
    - { name: node-version, command: [node, --version], description: a stand-in for your tests }
plugins:
  - { path: ${q(path.join(repo, 'templates/plugin/example.mjs'))}, options: { limit: 3 } }
`);
const env = { ...process.env, CONTRACT_RAG_CONFIG: configFile } as Record<string, string>;
const cli = ['--import', 'tsx', path.join(repo, 'src/cli.ts')];

const questions: [string, string, Record<string, unknown>][] = [
  ['Is there already a helper to format money?', 'match_internal_utilities', { query: 'format currency', service: 'python-app' }],
  ['Where is createPool and who imports it?', 'find_symbol', { name: 'createPool' }],
  ['What do the docs say about hooks?', 'search_documents', { query: 'install hooks' }],
  ['Which files export the most? (example plugin)', 'largest_modules', {}],
  ['Do the checks pass?', 'run_check', { name: 'node-version' }],
];

// The config is read when the module loads, so point it at the demo file first.
process.env.CONTRACT_RAG_CONFIG = configFile;
const { createPool, dropSchema, ping } = await import('../src/db/index.js');
const admin = createPool();
try {
  await ping(admin).catch((err: Error) => {
    throw new Error(`PostgreSQL is not reachable (${err.message}); run \`yarn db:up\` first`);
  });
  const indexed = spawnSync(process.execPath, [...cli, 'index'], { cwd: repo, env, encoding: 'utf8' });
  if (indexed.status !== 0) throw new Error(`index failed:\n${indexed.stderr}`);
  const client = new Client({ name: 'demo', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...cli, 'serve'], cwd: repo, env, stderr: 'ignore' }));
  for (const [question, name, args] of questions) {
    const started = performance.now();
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]!.text;
    console.log(`\n# ${question}\n${name} ${JSON.stringify(args)}  (${Math.round(performance.now() - started)} ms, ${text.length} characters)`);
    console.log(text.length > 900 ? `${text.slice(0, 900)}…` : text);
  }
  await client.close();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await dropSchema(admin, SCHEMA).catch(() => {});
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
}
