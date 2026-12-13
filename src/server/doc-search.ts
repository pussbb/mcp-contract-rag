import { config } from '../config.js';
import { logError } from '../log.js';
import { searchDocs, type SearchResult } from '../db/docs.js';
import { httpError, modelBreaker } from '../triage/lmstudio.js';

/**
 * Search documentation with PostgreSQL full-text search and local AI relevance scoring.
 * Returns documents that match the query, scored by both full-text search and AI relevance.
 */
export async function searchDocuments(query: string, pool: any, service?: string): Promise<{ query: string; triage?: string; results: DocumentResult[] }> {
  // Stage 1: PostgreSQL full-text search (a small candidate pool, ranked by ts_rank)
  const dbResults = withMinRank(await searchDocs(pool, query, 10, service), config.docs.minRank);
  if (!dbResults.length) return { query, results: [] };

  // Stage 2: local AI picks the relevant candidates (if enabled); on any failure keep the rank order.
  let preferred = new Set<number>();
  let mode: string | undefined;
  if (config.triage.enabled) {
    const triaged = await triageDocs(query, dbResults);
    mode = triaged.mode;
    if (triaged.mode === 'llm') preferred = new Set(triaged.contracts.map((c) => c.id));
  }

  // Snippets only: the agent has the path and can Read the document when it needs the rest.
  const results = dbResults
    .map((r, i) => ({ r, i, picked: preferred.has(i) }))
    .sort((a, b) => Number(b.picked) - Number(a.picked) || a.i - b.i)
    .filter((x) => mode !== 'llm' || x.picked)
    .slice(0, config.docs.resultLimit)
    .map(({ r }) => ({ service: r.service, path: r.path, name: r.name, language: r.language, rank: Number(r.rank.toFixed(4)), snippet: r.snippet }));
  return { query, ...(mode ? { triage: mode } : {}), results };
}

/**
 * Drops weak full-text hits before the model sees them: it rarely answers "none", so junk would be picked.
 * A document that matched every word of a multi-word query stays whatever its rank, because `ts_rank`
 * of words far apart in a long document is near 0 although the match is real.
 */
export function withMinRank<T extends { rank: number; matchedAll?: boolean }>(results: T[], minRank: number): T[] {
  return minRank > 0 ? results.filter((r) => r.matchedAll || r.rank >= minRank) : results;
}

interface DocumentResult {
  service: string;
  path: string;
  name: string;
  language: string;
  rank: number;
  snippet: string;
}

interface TriageDoc {
  id: number;
  content: string;
  path: string;
}

interface TriageResult {
  mode: string;
  contracts: TriageDoc[];
}

const CHARS_PER_TOKEN = 4;
const INTRO_CHARS = 300;

/** Characters each candidate may take so that all of them together fit `docs.maxTokens`. */
function excerptBudget(count: number): number {
  return Math.floor((config.docs.maxTokens * CHARS_PER_TOKEN) / Math.max(1, count));
}

/**
 * What the model sees of one document: its opening (title and intro) and the passage that matched the
 * query, not the whole text. A small model judges relevance far better from this than from the first
 * thousands of characters, and the prompt stays short and fast.
 */
export function docExcerpt(r: Pick<SearchResult, 'content' | 'snippet'>, budget: number): string {
  const flat = (t: string) => t.replace(/<\/?b>/g, '').replace(/\s+/g, ' ').trim();
  const intro = flat(r.content.slice(0, INTRO_CHARS * 2)).slice(0, Math.min(INTRO_CHARS, Math.floor(budget / 2)));
  const match = flat(r.snippet ?? '');
  const label = '\n...matching passage: ';
  const room = budget - intro.length - label.length;
  return match && room > 0 && !intro.includes(match.slice(0, 40)) ? `${intro}${label}${match.slice(0, room)}` : intro;
}

/** Use local AI to score document relevance. */
async function triageDocs(query: string, results: SearchResult[]): Promise<TriageResult> {
  const candidates = results.slice(0, 10);
  const docs = candidates.map((r, i) => ({ id: i, content: docExcerpt(r, excerptBudget(candidates.length)), path: r.path }));

  if (docs.length === 0) {
    return { mode: 'fallback', contracts: [] };
  }

  if (modelBreaker.isOpen) return { mode: 'fallback', contracts: docs };
  try {
    const list = docs
      .map((d, i) => `[${i}] ${d.path}\n${d.content}`)
      .join('\n\n---\n\n');

    const res = await fetch(`${config.triage.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(config.triage.timeoutMs),
      body: JSON.stringify({
        model: config.triage.model,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content: `You pick documentation that answers a search query. Each candidate shows the document's path, its opening and the passage that matched. Return the indexes of the documents that really answer the query, best first, at most 5. Skip documents that only share words with the query. If none answers it, return an empty list. Answer only with JSON: {"selected":[0,1]}`,
          },
          { role: 'user', content: `Query: ${query}\n\nDocuments:\n${list}` },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'selection',
            strict: true,
            schema: {
              type: 'object',
              properties: { selected: { type: 'array', items: { type: 'integer' } } },
              required: ['selected'],
              additionalProperties: false,
            },
          },
        },
      }),
    });

    if (!res.ok) throw await httpError(res);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const parsed: unknown = JSON.parse(data.choices?.[0]?.message?.content ?? '');
    const selected = (parsed as { selected?: unknown }).selected;
    if (!Array.isArray(selected)) throw new Error('malformed triage response');

    const seen = new Set<number>();
    for (const i of selected) {
      if (Number.isInteger(i) && i >= 0 && i < docs.length) seen.add(i as number);
    }

    modelBreaker.succeed();
    return { mode: 'llm', contracts: docs.filter((d) => seen.has(d.id)) };
  } catch (err) {
    modelBreaker.fail();
    logError(`doc triage skipped (model ${config.triage.model} at ${config.triage.url})`, err);
    return { mode: 'fallback', contracts: docs };
  }
}
