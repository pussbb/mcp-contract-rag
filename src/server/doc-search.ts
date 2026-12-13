import { config } from '../config.js';
import { logError } from '../log.js';
import { searchDocs, type SearchResult } from '../db/docs.js';
import { modelBreaker } from '../triage/lmstudio.js';

/**
 * Search documentation with PostgreSQL full-text search and local AI relevance scoring.
 * Returns documents that match the query, scored by both full-text search and AI relevance.
 */
export async function searchDocuments(query: string, pool: any, service?: string): Promise<{ query: string; triage?: string; results: DocumentResult[] }> {
  // Stage 1: PostgreSQL full-text search (a small candidate pool, ranked by ts_rank)
  const dbResults = await searchDocs(pool, query, 10, service);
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

/** Use local AI to score document relevance. */
async function triageDocs(query: string, results: SearchResult[]): Promise<TriageResult> {
  // Prepare content for AI (fit within token limit)
  const maxTokens = config.docs.maxTokens;
  const estimatedCharsPerToken = 4;
  const maxChars = maxTokens * estimatedCharsPerToken;

  const docs = results.slice(0, 10).map((r, i) => ({
    id: i,
    content: r.content.slice(0, maxChars),
    path: r.path,
  }));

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
            content: `You score documentation relevance for a search query. Given a query and numbered document excerpts, return the indexes of the most relevant documents (max 5). Score based on how well the document answers the query. Answer only with JSON: {"selected":[0,1]}`,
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

    if (!res.ok) throw new Error(`LM Studio HTTP ${res.status}`);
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
