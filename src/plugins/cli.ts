import { existsSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { createPool, ensureSchema } from '../db/index.js';
import { describeError } from '../log.js';
import { repoRoot } from '../paths.js';
import { registerPlugin } from '../setup/config-cli.js';
import { runAndRecord } from './checks.js';
import { closePlugins, loadPlugins } from './loader.js';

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

/** `contract-rag plugins`: loads every plugin and lists its tools, to test a plugin without an MCP client. */
export async function listPluginsCli(): Promise<void> {
  const pool = createPool();
  const plugins = await loadPlugins(pool, (file, err) => {
    console.log(`FAILED  ${file}: ${describeError(err)}`);
    process.exitCode = 1;
  });
  for (const p of plugins) {
    console.log(`ok      ${p.name}`);
    for (const t of p.tools) console.log(`          ${t.name}${t.readOnly ? ' (read-only)' : ''}: ${t.description}`);
  }
  if (!plugins.length && !process.exitCode) console.log('No plugins configured: see docs/plugins.md');
  await closePlugins(plugins);
  await pool.end();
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
    registerPlugin(config.file, file);
    console.log(`Added it to \`plugins\` in ${config.file}`);
  } else console.log(`Add it to contract-rag.yaml:\n  plugins:\n    - path: ./${path.relative(config.baseDir, file)}`);
  console.log('\nSet its `options` if it has any (see the top of the file), test it with `contract-rag plugins`, then restart the MCP server: agents see its tools from then on.');
}
