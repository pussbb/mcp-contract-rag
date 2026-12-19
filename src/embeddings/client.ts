import { config } from '../config.js';
import { httpError } from '../triage/client.js';
import { Breaker } from '../triage/breaker.js';

/** Everything needed to call the embedding endpoint. */
export interface EmbeddingSettings {
  url: string;
  model: string;
  apiKey?: string;
  dimensions: number;
  documentPrefix: string;
  queryPrefix: string;
  timeoutMs: number;
}

export type EmbedKind = 'document' | 'query';

/** Shared by every query embedding: after a failure, searches skip the endpoint for `cooldownMs`. */
export const embeddingBreaker = new Breaker(() => config.embeddings.cooldownMs);

/** The `embeddings` config with the key from the environment when not set. */
export function resolveEmbeddings(cfg: typeof config.embeddings = config.embeddings, env: Record<string, string | undefined> = process.env): EmbeddingSettings {
  return {
    url: cfg.url.replace(/\/+$/, ''),
    model: cfg.model,
    apiKey: cfg.apiKey || env.OPENAI_API_KEY || undefined,
    dimensions: cfg.dimensions,
    documentPrefix: cfg.documentPrefix,
    queryPrefix: cfg.queryPrefix,
    timeoutMs: cfg.timeoutMs,
  };
}

/** `model at url`, for log lines (never the key). */
export const describeEmbeddings = (s: EmbeddingSettings = resolveEmbeddings()): string => `embedding model ${s.model} at ${s.url}`;

/**
 * Embeds `texts` with an OpenAI-compatible `/embeddings` endpoint (LM Studio, Ollama, OpenAI, ...), one vector per
 * text in order. Throws when the reply is not that: a wrong count or a vector of another size than `dimensions`
 * would otherwise be stored and break every later search.
 */
export async function embedTexts(texts: string[], kind: EmbedKind, s: EmbeddingSettings = resolveEmbeddings(), timeoutMs: number = s.timeoutMs): Promise<number[][]> {
  if (!texts.length) return [];
  const prefix = kind === 'query' ? s.queryPrefix : s.documentPrefix;
  const res = await fetch(`${s.url}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ model: s.model, input: texts.map((t) => prefix + t) }),
  });
  if (!res.ok) throw await httpError(res, 'Embeddings API');
  const data = (await res.json()) as { data?: { index?: number; embedding?: unknown }[] };
  const items = [...(data.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (items.length !== texts.length) throw new Error(`embeddings API returned ${items.length} vectors for ${texts.length} texts`);
  return items.map((it) => {
    const v = it.embedding;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) throw new Error('malformed embedding in the reply');
    if (v.length !== s.dimensions) throw new Error(`model ${s.model} returned ${v.length} dimensions, embeddings.dimensions is ${s.dimensions}`);
    return v as number[];
  });
}

/** Text embedded for one export: the name split into words (camelCase and snake_case), kind, description and signature. */
export function exportText(e: { name: string; type: string; description: string | null; signature: string }): string {
  const words = e.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/[_-]+/g, ' ');
  return [`${e.type} ${e.name} (${words})`, e.description ?? '', e.signature.slice(0, 1000)].filter(Boolean).join('\n');
}

/** pgvector text literal for a vector: `[0.1,0.2]`. */
export const toVectorLiteral = (v: number[]): string => `[${v.join(',')}]`;
