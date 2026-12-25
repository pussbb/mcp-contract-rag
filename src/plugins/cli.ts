import { existsSync, mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { createPool, ensureSchema } from '../db/index.js';
import { describeError } from '../log.js';
import { repoRoot } from '../paths.js';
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

/** `contract-rag new-plugin <file>`: writes the example plugin, never over an existing file. */
export function newPluginCli(target: string | undefined): void {
  if (!target) {
    console.error('Usage: contract-rag new-plugin <file.mjs>');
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
  copyFileSync(path.join(repoRoot, 'templates', 'plugin', 'example.mjs'), file);
  console.log(`Wrote ${file}\n\nAdd it to contract-rag.yaml:\n  plugins:\n    - path: ./${path.relative(config.baseDir, file)}\n\nThen test it with: contract-rag plugins`);
}
