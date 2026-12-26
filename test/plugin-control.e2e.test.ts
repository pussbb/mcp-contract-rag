import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import pg from 'pg';

// `contract-rag plugins enable|disable|remove`, through the real CLI.
const url = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:45432/contract_rag';
const SCHEMA = 'contract_rag_control_test';
const repo = path.resolve(import.meta.dirname, '..');
const admin = new pg.Pool({ connectionString: url, max: 1 });
const dbUp = await admin.query('SELECT 1').then(() => true, () => false);
const opts = { skip: !dbUp && 'PostgreSQL not reachable', timeout: 60_000 };
const dir = mkdtempSync(path.join(tmpdir(), 'crag-control-'));
const main = path.join(dir, 'contract-rag.yaml');
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'plugins', ...args], { cwd: repo, env: { ...process.env, CONTRACT_RAG_CONFIG: main }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
};
const schemas = async () => (await admin.query(`SELECT nspname FROM pg_namespace WHERE starts_with(nspname, $1) ORDER BY 1`, [SCHEMA])).rows.map((r) => r.nspname);
const dropAll = async () => {
  for (const s of await schemas()) await admin.query(`DROP SCHEMA "${s}" CASCADE`);
};
/** What a plugin with this name would have stored. */
const store = (name: string) => admin.query(`CREATE SCHEMA ${SCHEMA}_plugin_${name}; CREATE TABLE ${SCHEMA}_plugin_${name}.plugin_migrations (version INT); CREATE TABLE ${SCHEMA}_plugin_${name}.notes (a INT); INSERT INTO ${SCHEMA}_plugin_${name}.notes VALUES (1), (2)`);

after(async () => {
  if (dbUp) await dropAll();
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

test('a plugin can be switched off and on, and removed together with its tables only', opts, async () => {
  await dropAll();
  const plugin = (name: string) => `export default () => ({ name: '${name}', migrations: ['CREATE TABLE notes (a INT)'], tools: [{ name: '${name.replace('-', '_')}_tool', description: 'd', run: () => 1 }] });\n`;
  writeFileSync(path.join(dir, 'a.mjs'), plugin('my-notes')); // the name differs from the file name
  writeFileSync(path.join(dir, 'b.mjs'), plugin('other'));
  writeFileSync(main, `# team config\ndatabase: { url: "${url}", schema: ${SCHEMA} }\nplugins:\n  - path: ./a.mjs # notes\n  - path: ./b.mjs\n`);
  await store('my_notes');
  await store('other');
  await admin.query(`CREATE SCHEMA ${SCHEMA}_plugin_foreign; CREATE TABLE ${SCHEMA}_plugin_foreign.mine (a INT)`); // no plugin made this

  assert.match(cli('disable', 'my-notes').out, /a\.mjs is disabled/);
  const off = cli().out;
  assert.match(off, /off {5}\.\/a\.mjs/);
  assert.doesNotMatch(off, /my_notes_tool/);
  assert.match(off, /my_notes \(notes: 2 rows\)/, 'the data of a disabled plugin stays');
  cli('enable', 'a');
  assert.match(cli().out, /my_notes_tool/);

  const asks = cli('remove', 'my-notes');
  assert.equal(asks.status, 1);
  assert.match(asks.out, /notes: 2 rows[\s\S]*--yes/);
  assert.equal((await schemas()).length, 3, 'nothing deleted without --yes');
  assert.match(readFileSync(main, 'utf8'), /a\.mjs/);

  assert.equal(cli('remove', 'my-notes', '--yes').status, 0);
  assert.deepEqual(await schemas(), [`${SCHEMA}_plugin_foreign`, `${SCHEMA}_plugin_other`]);
  const yaml = readFileSync(main, 'utf8');
  assert.match(yaml, /^# team config/);
  assert.doesNotMatch(yaml, /a\.mjs/);
  assert.ok(existsSync(path.join(dir, 'a.mjs')), 'the module file is the user\'s');

  // An entry deleted by hand: the tables can still be listed and removed.
  writeFileSync(main, `database: { url: "${url}", schema: ${SCHEMA} }\n`);
  assert.match(cli().out, /plugin_other \(notes: 2 rows\)/);
  assert.equal(cli('remove', 'other', '--yes').status, 0);
  assert.match(cli('remove', 'foreign', '--yes').out, /No plugin "foreign"/);
  assert.deepEqual(await schemas(), [`${SCHEMA}_plugin_foreign`]);
});
