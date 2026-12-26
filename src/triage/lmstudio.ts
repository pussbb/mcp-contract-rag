import { config } from '../config.js';
import { logError } from '../log.js';
import type { Contract } from '../db/index.js';
import { Breaker } from './breaker.js';
import { describeTriage, selectIndexes } from './client.js';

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
    logError(`triage skipped (${describeTriage()})`, err);
  }
  return { mode: 'fallback', contracts: candidates };
}

export { httpError } from '../llm/http.js';

async function askModel(query: string, candidates: Contract[]): Promise<Contract[]> {
  const list = candidates
    .map((c, i) => `[${i}] ${c.name} (${c.type}) in ${c.service}:${c.path}\n    ${c.signature.split('\n')[0]}\n    ${c.description ?? c.generatedDescription ?? ''}`)
    .join('\n');
  const picked = await selectIndexes({
    system: `You select existing internal code that a developer can reuse. Given a request and numbered candidates, return the indexes of the ${config.triage.keep} best matches at most, best first. Skip candidates that are unrelated, incompatible or deprecated. Answer only with JSON: {"selected":[0,1]}`,
    user: `Request: ${query}\n\nCandidates:\n${list}`,
  }, candidates.length);
  return picked.slice(0, config.triage.keep).map((i) => candidates[i]!);
}
