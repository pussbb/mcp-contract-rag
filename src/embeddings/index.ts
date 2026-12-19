import type pg from 'pg';
import { config } from '../config.js';
import { countPendingEmbeddings, pendingEmbeddings, storeEmbeddings } from '../db/index.js';
import { logError } from '../log.js';
import { describeEmbeddings, embeddingBreaker, embedTexts, exportText, resolveEmbeddings, toVectorLiteral } from './client.js';

/**
 * Embeds every export that has no vector yet, in batches. Keyword search never waits for this: rows
 * without a vector are simply not semantic candidates. Stops at the first failed batch (endpoint down,
 * wrong dimensions) and returns what it stored; the next run continues where this one stopped.
 */
export async function embedPending(pool: pg.Pool, log: (m: string) => void = () => {}): Promise<{ embedded: number; failed: boolean }> {
  if (!config.embeddings.enabled) return { embedded: 0, failed: false };
  const settings = resolveEmbeddings();
  let total: number;
  try {
    total = await countPendingEmbeddings(pool);
  } catch (err) {
    log(`Embeddings skipped, the embedding column is not available (pgvector missing?): ${err instanceof Error ? err.message : String(err)}`);
    return { embedded: 0, failed: true };
  }
  if (!total) return { embedded: 0, failed: false };
  log(`Embedding ${total} exports with ${describeEmbeddings(settings)}`);
  let embedded = 0;
  try {
    for (;;) {
      const batch = await pendingEmbeddings(pool, config.embeddings.batchSize);
      if (!batch.length) break;
      const vectors = await embedTexts(batch.map(exportText), 'document', settings);
      await storeEmbeddings(pool, batch.map((b) => b.id), vectors.map(toVectorLiteral));
      embedded += batch.length;
      if (embedded % (config.embeddings.batchSize * 10) < batch.length) log(`  embedded ${embedded}/${total}`);
    }
  } catch (err) {
    log(`Embedding stopped after ${embedded}/${total}: ${err instanceof Error ? err.message : String(err)}`);
    return { embedded, failed: true };
  }
  return { embedded, failed: false };
}

/**
 * The pgvector literal for a search query, or undefined when semantic search is off, the endpoint is cooling
 * down after a failure, or this call fails: the search then runs on keywords alone.
 */
export async function embedQuery(query: string, timeoutMs: number = config.embeddings.queryTimeoutMs): Promise<string | undefined> {
  if (!config.embeddings.enabled || embeddingBreaker.isOpen) return undefined;
  try {
    const [vector] = await embedTexts([query], 'query', resolveEmbeddings(), timeoutMs);
    embeddingBreaker.succeed();
    return vector ? toVectorLiteral(vector) : undefined;
  } catch (err) {
    embeddingBreaker.fail();
    logError(`semantic search skipped (${describeEmbeddings()})`, err);
    return undefined;
  }
}
