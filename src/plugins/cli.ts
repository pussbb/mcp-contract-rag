import { existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { config } from '../config.js';
import { createPool, dropPluginSchema, ensureSchema, pluginTables, type PluginTables } from '../db/index.js';
import { describeError } from '../log.js';
import { repoRoot } from '../paths.js';
import { registerPlugin, setPluginEnabled, unregisterPlugin } from '../setup/config-cli.js';
import { runAndRecord } from './checks.js';
import { closePlugins, loadPlugins, pluginNames } from './loader.js';

/** `contract-rag check [name...]`: runs the named checks (all without a name), stores the results, exits 1 when one does not pass. */
export async function runCheckCli(names: string[]): Promise<void> {
  const known = config.checks.commands.map((c) => c.name);
  const wanted = names.length ? names : known;
  const unknown = wanted.filter((n) => !known.includes(n));
  if (!known.length || unknown.length) {
    console.error(known.length ? `Unknown check: ${unknown.join(', ')}. Configured: ${known.join(', ')}` : 'No checks configured: add `checks.commands` to contract-rag.yaml (docs/plugins.md)');
    process.exitCode = 1;
    return;
  }
  const pool = createPool();
  try {
    await ensureSchema(pool);
    for (const name of wanted) {
      const r = await runAndRecord(pool, name);
      console.log(`${r.status.toUpperCase().padEnd(8)}${name} (${(r.durationMs / 1000).toFixed(1)} s)`);
      if (r.status !== 'passed') {
        console.log(r.output);
        process.exitCode = 1;
      }
    }
  } finally {
    await pool.end();
  }
}

const describeTables = ({ schema, tables }: PluginTables): string => `${schema} (${tables.map((t) => `${t.name}: ${t.rows} rows`).join(', ') || 'no tables'})`;

/** `contract-rag plugins`: loads every plugin and lists its tools, to test a plugin without an MCP client. */
async function listPlugins(pool: pg.Pool): Promise<void> {
  const plugins = await loadPlugins(pool, (file, err) => {
    console.log(`FAILED  ${file}: ${describeError(err)}`);
    process.exitCode = 1;
  });
  for (const p of plugins) {
    console.log(`ok      ${p.name}`);
    for (const t of p.tools) console.log(`          ${t.name}${t.readOnly ? ' (read-only)' : ''}: ${t.description}`);
  }
  for (const entry of config.plugins.filter((e) => !e.enabled)) console.log(`off     ${entry.path}`);
  if (!plugins.length && !config.plugins.length) console.log('No plugins configured: see docs/plugins.md');
  await closePlugins(plugins);
  const stored = await pluginTables(pool).catch(() => []); // listing the tools works without a database
  if (stored.length) console.log(`\nPlugin tables:\n${stored.map((s) => `  ${describeTables(s)}`).join('\n')}\nDelete the tables of a plugin with: contract-rag plugins remove <name>`);
}

const baseName = (file: string): string => path.basename(file, path.extname(file));

/**
 * The entry in `plugins` that `wanted` means, by plugin name, path or file name; and the plugin's own name, which
 * decides its schema. A module that does not load is still found by path or file name.
 */
async function findPlugin(pool: pg.Pool, wanted: string): Promise<{ index: number; name: string; loads: boolean }> {
  const names = await pluginNames(pool);
  const matches = config.plugins.map((entry, index) => ({ index, entry, name: names[index] ?? null }))
    .filter(({ entry, name }) => name === wanted || entry.path === wanted || baseName(entry.path) === wanted || path.resolve(config.baseDir, entry.path) === path.resolve(wanted));
  if (matches.length > 1) throw new Error(`"${wanted}" matches ${matches.map((m) => m.entry.path).join(' and ')}: give the path`);
  const [match] = matches;
  return { index: match?.index ?? -1, name: match?.name ?? baseName(match?.entry.path ?? wanted), loads: Boolean(match?.name) };
}

async function removePlugin(pool: pg.Pool, wanted: string, confirmed: boolean): Promise<void> {
  const { index, name, loads } = await findPlugin(pool, wanted);
  const all = await pluginTables(pool);
  const stored = all.find((s) => s.schema === `${config.database.schema}_plugin_${name.replaceAll('-', '_')}`);
  if (index < 0 && !stored) throw new Error(`No plugin "${wanted}" in ${config.file ?? 'the config'} and no tables of one`);
  const entry = config.plugins[index];
  if (stored && !confirmed) {
    console.log(`This deletes the data of ${name}: ${describeTables(stored)}\nRun it again with --yes to do that. To keep the data, use: contract-rag plugins disable ${wanted}`);
    process.exitCode = 1;
    return;
  }
  // The entry goes first: a running server then no longer creates the tables again after a restart.
  if (entry) console.log(`Removed ${entry.path} from ${unregisterPlugin(config.file!, index)}. The module file itself is still there.`);
  if (stored) {
    await dropPluginSchema(pool, stored.schema);
    console.log(`Deleted ${describeTables(stored)}`);
  }
  if (!stored && !loads && all.length) console.log(`The module does not load, so its own name is unknown. If one of these belongs to it, remove that by name: ${all.map((s) => s.schema).join(', ')}`);
  console.log('Restart the MCP server.');
}

/** `contract-rag plugins [enable|disable|remove <name>]`. */
export async function runPluginsCli(args: string[]): Promise<void> {
  const [action, wanted] = args.filter((a) => a !== '--yes');
  const pool = createPool();
  try {
    if (!action) await listPlugins(pool);
    else if (!wanted || !['enable', 'disable', 'remove'].includes(action)) throw new Error('Usage: contract-rag plugins [enable|disable|remove <name>] [--yes]');
    else if (action === 'remove') await removePlugin(pool, wanted, args.includes('--yes'));
    else {
      const { index } = await findPlugin(pool, wanted);
      if (index < 0) throw new Error(`No plugin "${wanted}" in ${config.file ?? 'the config'}`);
      console.log(`${config.plugins[index]!.path} is ${action}d in ${setPluginEnabled(config.file!, index, action === 'enable')}. Restart the MCP server.`);
    }
  } catch (err) {
    console.error(describeError(err));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

/** `contract-rag new-plugin <file> [template]`: writes a plugin from `templates/plugin`, never over an existing file, and adds it to contract-rag.yaml. */
export function newPluginCli(target: string | undefined, template = 'example'): void {
  const dir = path.join(repoRoot, 'templates', 'plugin');
  const templates = readdirSync(dir).map((f) => path.basename(f, '.mjs'));
  if (!target || !templates.includes(template)) {
    console.error(`Usage: contract-rag new-plugin <file.mjs> [${templates.join('|')}]`);
    process.exitCode = 1;
    return;
  }
  const file = path.resolve(target);
  if (existsSync(file)) {
    console.error(`${file} already exists`);
    process.exitCode = 1;
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(path.join(dir, `${template}.mjs`), file);
  console.log(`Wrote ${file}`);
  if (config.file && existsSync(config.file)) {
    console.log(`Added it to \`plugins\` in ${registerPlugin(config.file, file)}`);
  } else console.log(`Add it to contract-rag.yaml:\n  plugins:\n    - path: ./${path.relative(config.baseDir, file)}`);
  console.log('\nSet its `options` if it has any (see the top of the file), test it with `contract-rag plugins`, then restart the MCP server: agents see its tools from then on.');
}
