/**
 * Trial: do model-written descriptions of undocumented exports improve search? Works on a throwaway index only.
 *
 *   CONTRACT_RAG_CONFIG=trial.yaml yarn tsx scripts/describe-trial.ts sample <dir> [count]   index, pick exports, write sample.json
 *   CONTRACT_RAG_CONFIG=trial.yaml yarn tsx scripts/describe-trial.ts describe <dir> model...  write the descriptions ahead of `run`
 *   CONTRACT_RAG_CONFIG=trial.yaml yarn tsx scripts/describe-trial.ts run <dir> [model...]   compare search before and after
 *   CONTRACT_RAG_CONFIG=trial.yaml yarn tsx scripts/describe-trial.ts clean                  drop the throwaway index
 *
 * `trial.yaml` needs a `database.schema` that ends in `_trial`, local models and `embeddings.enabled`. Between the steps,
 * write <dir>/questions.json by hand, before any description exists: [{ "q": "...", "service": "...", "path": "...", "name": "..." }].
 * After `sample` the index holds only documented exports and the sample, so that every row has a description in the
 * "after" run; otherwise the described rows would win just because their competitors have none.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../src/config.js';
import { createPool, dropSchema, ensureSchema, searchExports } from '../src/db/index.js';
import { embedPending, embedQuery } from '../src/embeddings/index.js';
import { askLlm, resolveLlm } from '../src/llm/index.js';
import { syncAll } from '../src/parser/indexer.js';

interface Item { service: string; path: string; name: string; type: string; signature: string; source: string }
interface Question { q: string; service: string; path: string; name: string }

if (!config.database.schema.endsWith('_trial')) throw new Error('refusing to run: database.schema must end in _trial, this script deletes and rewrites rows');
if (!config.embeddings.enabled) throw new Error('embeddings.enabled must be on');
const LIMIT = 12;
/** Requests sent to the model at once; LM Studio batches them. */
const PARALLEL = 4;
const pool = createPool();
const [command, dir = '.', ...rest] = process.argv.slice(2);
const file = (name: string) => path.join(dir, name);
const load = <T>(name: string): T => JSON.parse(readFileSync(file(name), 'utf8')) as T;
const save = (name: string, value: unknown) => writeFileSync(file(name), JSON.stringify(value, null, 1));
const keyOf = (e: { service: string; path: string; name: string }) => `${e.service}:${e.path}#${e.name}`;

/** The definition of `name`: its first line and what is indented below it, at most 60 lines. */
function definition(text: string, name: string): string | null {
  const lines = text.split(/\r?\n/);
  const escaped = name.replace(/\$/g, '\\$');
  const at = lines.findIndex((l) => new RegExp(String.raw`^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:def|class|function\*?|const|let)\s+${escaped}(?![\w$])`).test(l));
  if (at < 0) return null;
  const indent = lines[at]!.search(/\S/);
  let end = at + 1;
  while (end < lines.length && end - at < 60) {
    const line = lines[end]!;
    if (line.trim() && line.search(/\S/) <= indent && !/^\s*[)\]}]/.test(line)) break;
    end++;
  }
  return lines.slice(at, end).join('\n').trim().slice(0, 4000);
}

/** The same order on every run, unrelated to name, path or priority. */
const SHUFFLE = `md5(service_name || file_path || entity_name || 'trial')`;

async function sample(count: number): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await dropSchema(pool, config.database.schema);
  await ensureSchema(pool);
  await syncAll({ pool, log: console.error });
  const { rows } = await pool.query(
    `SELECT service_name AS service, file_path AS path, entity_name AS name, entity_type AS type, signature
       FROM codebase_exports WHERE coalesce(description, '') = '' AND entity_type IN ('function', 'hook') ORDER BY ${SHUFFLE}`,
  );
  const roots = new Map(config.services.map((s) => [s.name, s.root]));
  const items: Item[] = [];
  for (const row of rows as Omit<Item, 'source'>[]) {
    if (items.length === count) break;
    if (/(^|\/)(tests?|__tests?__|alembic|migrations|old)\//.test(row.path)) continue;
    const source = definition(readFileSync(path.join(roots.get(row.service)!, row.path), 'utf8'), row.name);
    if (source && source.split('\n').length >= 4) items.push({ ...row, source }); // a one-liner says all in its signature
  }
  await pool.query(
    `DELETE FROM codebase_exports WHERE coalesce(description, '') = ''
        AND (service_name, file_path, entity_name) NOT IN (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))`,
    [items.map((i) => i.service), items.map((i) => i.path), items.map((i) => i.name)],
  );
  const { rows: [left] } = await pool.query('SELECT count(*)::int AS n FROM codebase_exports');
  await embedPending(pool, console.error);
  save('sample.json', items);
  console.log(`${items.length} sampled, ${left.n} exports in the trial index`);
}

/** Sets the descriptions of the sample (null: none) and embeds those rows again. */
async function apply(items: Item[], descriptions: Record<string, string> | null): Promise<void> {
  await pool.query(
    `UPDATE codebase_exports e SET description = t.d, embedding = NULL
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS t(s, p, n, d)
      WHERE (e.service_name, e.file_path, e.entity_name) = (t.s, t.p, t.n)`,
    [items.map((i) => i.service), items.map((i) => i.path), items.map((i) => i.name), items.map((i) => descriptions?.[keyOf(i)] ?? null)],
  );
  const { failed } = await embedPending(pool);
  if (failed) throw new Error('embedding failed: is the embedding model available?');
}

/** 1-based rank of the wanted export per question; 0 when it is not in the first 12. */
async function ranks(questions: Question[]): Promise<{ keyword: number[]; hybrid: number[] }> {
  const out = { keyword: [] as number[], hybrid: [] as number[] };
  for (const q of questions) {
    const vector = await embedQuery(q.q, 60_000);
    if (!vector) throw new Error('the query could not be embedded');
    const rank = async (v?: string) => (await searchExports(pool, q.q, LIMIT, q.service, 1, v)).findIndex((r) => r.name === q.name && r.path === q.path) + 1;
    out.keyword.push(await rank());
    out.hybrid.push(await rank(vector));
  }
  return out;
}

async function describe(items: Item[], model: string): Promise<Record<string, string>> {
  const cache = `descriptions-${model.replace(/[^\w.-]+/g, '_')}.json`;
  const done: Record<string, string> = existsSync(file(cache)) ? load(cache) : {};
  const settings = { ...resolveLlm(), model };
  const started = Date.now();
  let made = 0;
  let failed = 0;
  const queue = items.filter((item) => !done[keyOf(item)]);
  const work = async (): Promise<void> => {
    for (let item = queue.shift(); item; item = queue.shift()) await one(item);
  };
  const one = async (item: Item): Promise<void> => {
    try {
      const { description } = await askLlm({
        system: 'Describe what this code does for a developer who searches for existing code to reuse. One or two sentences, at most 40 words. Say what it does and what it returns or changes, in plain words, including common terms for the task. State only what the code shows. Do not repeat the name and do not start with "This function".',
        input: `File: ${item.path}\n\n${item.source}`,
        schema: z.object({ description: z.string().min(1).max(600) }),
      }, settings);
      done[keyOf(item)] = description;
      made++;
    } catch (err) {
      failed++;
      console.error(`${keyOf(item)}: ${(err as Error).message} ${((err as Error).cause as Error | undefined)?.message ?? ''}`);
      if (failed > 10 && !made) throw new Error('the model does not answer', { cause: err });
    }
    if ((made + failed) % 25 === 0) console.error(`${model}: ${made} described, ${failed} failed`);
    save(cache, done);
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  if (made) console.log(`${model}: ${made} described, ${failed} failed, ${((Date.now() - started) / 1000 / (made + failed)).toFixed(1)} s each`);
  return done;
}

const summary = (r: number[]) => ({
  questions: r.length,
  first: r.filter((x) => x === 1).length,
  top3: r.filter((x) => x > 0 && x <= 3).length,
  top12: r.filter((x) => x > 0).length,
  mrr: Number((r.reduce((s, x) => s + (x ? 1 / x : 0), 0) / (r.length || 1)).toFixed(3)),
});

async function compare(models: string[]): Promise<void> {
  const items = load<Item[]>('sample.json');
  const questions = load<Question[]>('questions.json');
  const sampled = new Set(items.map(keyOf));
  const results: Record<string, { keyword: number[]; hybrid: number[] }> = {};
  await apply(items, null);
  results.before = await ranks(questions);
  for (const model of models) {
    await apply(items, await describe(items, model));
    results[model] = await ranks(questions);
  }
  await apply(items, null);
  save('results.json', { questions, results });
  const table: Record<string, unknown>[] = [];
  for (const [group, wanted] of [['undocumented', true], ['documented (control)', false]] as const) {
    const pick = (r: number[]) => r.filter((_, i) => sampled.has(keyOf(questions[i]!)) === wanted);
    for (const mode of ['keyword', 'hybrid'] as const) {
      for (const [run, r] of Object.entries(results)) table.push({ target: group, search: mode, run, ...summary(pick(r[mode])) });
    }
  }
  console.table(table);
}

try {
  if (command === 'sample') await sample(Number(rest[0] ?? 200));
  else if (command === 'describe') for (const model of rest) await describe(load<Item[]>('sample.json'), model);
  else if (command === 'run') await compare(rest.length ? rest : [resolveLlm().model]);
  else if (command === 'clean') await dropSchema(pool, config.database.schema);
  else console.error('Usage: describe-trial.ts sample|describe|run|clean <dir>');
} finally {
  await pool.end();
}
