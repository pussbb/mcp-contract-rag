import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { z } from 'zod';
import { config, type ServiceConfig } from '../config.js';
import { clearGeneratedDescriptions, createPool, ensureSchema, pruneGeneratedDescriptions, storeGeneratedDescriptions, undescribedExports, type UndescribedExport } from '../db/index.js';
import { embedPending } from '../embeddings/index.js';
import { describeModel } from '../llm/http.js';
import { askLlm, resolveLlm, type LlmSettings } from '../llm/index.js';
import { describeError } from '../log.js';
import { definitionHash, definitionOf } from '../parser/definition.js';
import { syncAll } from '../parser/indexer.js';

/** After this many failures in a row the model is taken to be down. */
const MAX_FAILURES = 10;
/** Vectors are renewed after this many descriptions, so that a stopped run leaves few rows without one. */
const EMBED_EVERY = 100;

/** Whether the model runs on this machine, so that source code does not leave it. */
export function isLocal(url: string): boolean {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '[::1]' || host === 'host.docker.internal' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Asks the model what `source` does, in words that a search is likely to use. */
export async function describeSource(file: string, source: string, settings: LlmSettings): Promise<string> {
  const { description } = await askLlm({
    system: 'Describe what this code does for a developer who searches for existing code to reuse. One or two sentences, at most 40 words. Say what it does and what it returns or changes, in plain words, including common terms for the task. State only what the code shows. Do not repeat the name and do not start with "This function".',
    input: `File: ${file}\n\n${source}`,
    schema: z.object({ description: z.string().trim().min(1).max(600) }),
  }, settings);
  return description;
}

interface Task extends UndescribedExport { source: string }

/** Reads the code of each export. Those that say no more than their signature, or that cannot be found, are left out. */
async function readTasks(rows: UndescribedExport[], services: ServiceConfig[]): Promise<Task[]> {
  const roots = new Map(services.map((s) => [s.name, s.root]));
  const texts = new Map<string, string>();
  const tasks: Task[] = [];
  for (const row of rows) {
    const file = path.join(roots.get(row.service)!, row.path);
    if (!texts.has(file)) texts.set(file, await readFile(file, 'utf8').catch(() => ''));
    const source = definitionOf(texts.get(file)!, row.name);
    if (source && source.split('\n').length >= config.enrich.minLines) tasks.push({ ...row, source });
  }
  return tasks;
}

export interface EnrichResult { described: number; failed: number; left: number; stopped: boolean }

/** Describes `tasks` with several requests at once and stores each result as it arrives, so the run can be stopped at any time. */
async function describeAll(pool: pg.Pool, tasks: Task[], settings: LlmSettings, log: (m: string) => void): Promise<EnrichResult> {
  const queue = [...tasks];
  const started = Date.now();
  let described = 0;
  let failed = 0;
  let inARow = 0;
  let embedding: Promise<unknown> | undefined;
  const work = async (): Promise<void> => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      if (inARow >= MAX_FAILURES) {
        queue.unshift(task);
        return;
      }
      let description: string;
      try {
        description = await describeSource(task.path, task.source, settings);
      } catch (err) {
        failed++;
        inARow++;
        log(`${task.service}:${task.path} ${task.name}: ${describeError(err).replace(/\s+/g, ' ').slice(0, 300)}`);
        continue;
      }
      inARow = 0;
      await storeGeneratedDescriptions(pool, [{ ...task, description, sourceHash: definitionHash(task.source), model: settings.model }]);
      described++;
      if (described % EMBED_EVERY === 0) {
        const perItem = (Date.now() - started) / (described + failed);
        log(`  ${described + failed}/${tasks.length}, about ${Math.ceil((queue.length * perItem) / 60_000)} min left`);
        await embedding;
        embedding = embedPending(pool);
      }
    }
  };
  await Promise.all(Array.from({ length: config.enrich.parallel }, work));
  await embedding;
  await embedPending(pool);
  return { described, failed, left: queue.length, stopped: inARow >= MAX_FAILURES };
}

const USAGE = `contract-rag enrich [--service=N] [--limit=N] [--dry-run]
                    let the model under llm describe exports that have no doc comment, so that search finds them
contract-rag enrich --clear [--service=N]
                    remove all generated descriptions`;

export async function runEnrichCli(args: string[]): Promise<void> {
  const option = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const unknown = args.filter((a) => !/^--(service=.+|limit=\d+|dry-run|clear)$/.test(a));
  const only = option('service');
  const services = config.services.filter((s) => !only || s.name === only);
  if (unknown.length || !services.length) {
    console.error(`${unknown.length ? `Unknown argument: ${unknown.join(' ')}` : `Unknown service "${only}"`}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const settings = resolveLlm();
  const pool = createPool();
  const log = (m: string) => console.error(m);
  try {
    await ensureSchema(pool);
    if (args.includes('--clear')) {
      const removed = await clearGeneratedDescriptions(pool, only ? [only] : null);
      await embedPending(pool, log);
      console.log(`${removed} generated descriptions removed`);
      return;
    }
    const names = services.map((s) => s.name);
    await syncAll({ pool, services, log });
    await pruneGeneratedDescriptions(pool, names);
    const tasks = (await readTasks(await undescribedExports(pool, names, config.enrich.types), services)).slice(0, Number(option('limit') ?? Infinity));
    console.log(`${tasks.length} exports to describe with ${describeModel(settings)}`);
    if (args.includes('--dry-run') || !tasks.length) return;
    if (!isLocal(settings.url) && !config.enrich.allowRemote) {
      console.error(`This would send the source of ${tasks.length} functions and classes to ${new URL(settings.url).host}. Use a local model (llm.url), or set enrich.allowRemote: true if that is fine.`);
      process.exitCode = 1;
      return;
    }
    const r = await describeAll(pool, tasks, settings, log);
    console.log(`${r.described} described, ${r.failed} failed${r.left ? `, ${r.left} left` : ''}`);
    if (r.stopped) {
      console.error(`Stopped after ${MAX_FAILURES} failures in a row. Run it again when the model answers: it continues where it stopped.`);
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}
