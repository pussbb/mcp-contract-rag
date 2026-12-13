import { config } from '../config.js';
import { logError } from '../log.js';
import type { Contract } from '../db/index.js';
import { Breaker } from './breaker.js';

/** Shared by every local-model call (contract and document triage). */
export const modelBreaker = new Breaker(() => config.triage.cooldownMs);

export type TriageMode = 'llm' | 'fallback' | 'off';

export interface TriageResult {
  mode: TriageMode;
  contracts: Contract[];
}

/**
 * Tier 2: ask a small local model which candidates fit the query. The model only returns
 * indexes; contracts are mapped back from the database rows so it cannot alter signatures.
 * Any failure (offline, timeout, bad JSON, empty pick) returns the Tier 1 rows unchanged.
 */
export async function triage(query: string, candidates: Contract[]): Promise<TriageResult> {
  if (!config.triage.enabled) return { mode: 'off', contracts: candidates };
  if (candidates.length <= config.triage.keep) return { mode: 'fallback', contracts: candidates };
  if (modelBreaker.isOpen) return { mode: 'fallback', contracts: candidates };
  try {
    const picked = await askModel(query, candidates);
    modelBreaker.succeed();
    if (picked.length) return { mode: 'llm', contracts: picked };
  } catch (err) {
    modelBreaker.fail();
    logError(`triage skipped (model ${config.triage.model} at ${config.triage.url})`, err);
  }
  return { mode: 'fallback', contracts: candidates };
}

/** An Error for a non-2xx LM Studio reply that carries its reason (e.g. "model needs 47 GB"), not just the status. */
export async function httpError(res: Response): Promise<Error> {
  let reason = '';
  try {
    const body = (await res.text()).trim();
    try {
      const msg = (JSON.parse(body) as { error?: { message?: unknown } | string }).error;
      reason = typeof msg === 'string' ? msg : typeof msg?.message === 'string' ? msg.message : body;
    } catch {
      reason = body;
    }
  } catch {
    // an unreadable body leaves just the status
  }
  return new Error(`LM Studio HTTP ${res.status}${reason ? `: ${reason.slice(0, 300)}` : ''}`);
}

async function askModel(query: string, candidates: Contract[]): Promise<Contract[]> {
  const list = candidates
    .map((c, i) => `[${i}] ${c.name} (${c.type}) in ${c.service}:${c.path}\n    ${c.signature.split('\n')[0]}\n    ${c.description ?? ''}`)
    .join('\n');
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
          content: `You select existing internal code that a developer can reuse. Given a request and numbered candidates, return the indexes of the ${config.triage.keep} best matches at most, best first. Skip candidates that are unrelated, incompatible or deprecated. Answer only with JSON: {"selected":[0,1]}`,
        },
        { role: 'user', content: `Request: ${query}\n\nCandidates:\n${list}` },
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
    if (Number.isInteger(i) && i >= 0 && i < candidates.length) seen.add(i as number);
  }
  return [...seen].slice(0, config.triage.keep).map((i) => candidates[i]!);
}
