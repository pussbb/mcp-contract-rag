import type pg from 'pg';
import { config } from '../config.js';

// Same lock as ensureSchema: both change DDL.
const SCHEMA_LOCK_ID = 7_340_120;

/** What the stored vectors were made with; when it changes they are dropped and re-embedded. */
const embeddingKey = (): string => JSON.stringify([config.embeddings.model, config.embeddings.dimensions, config.embeddings.documentPrefix]);

/**
 * Adds the `embedding` column and its HNSW index to codebase_exports. It is not in schema.sql because the
 * vector size comes from the YAML and the `vector` extension (pgvector) is optional. Idempotent: a stored key
 * of model, dimensions and prefix makes the common case one SELECT; a changed key drops the column, so every
 * export is embedded again.
 */
export async function ensureEmbeddingSchema(pool: pg.Pool): Promise<void> {
  const key = embeddingKey();
  const stored = await pool.query(`SELECT value FROM codebase_meta WHERE key = 'embedding_key'`);
  if (stored.rows[0]?.value === key) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_ID]);
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    } catch (err) {
      throw new Error(`embeddings.enabled needs the pgvector extension (docker image pgvector/pgvector:pg18): ${err instanceof Error ? err.message : String(err)}`);
    }
    await client.query('ALTER TABLE codebase_exports DROP COLUMN IF EXISTS embedding');
    // dimensions is a zod-validated integer, so it is safe to inline.
    await client.query(`ALTER TABLE codebase_exports ADD COLUMN embedding vector(${Math.trunc(config.embeddings.dimensions)})`);
    await client.query('CREATE INDEX IF NOT EXISTS idx_exports_embedding ON codebase_exports USING hnsw (embedding vector_cosine_ops)');
    await client.query(
      `INSERT INTO codebase_meta (key, value) VALUES ('embedding_key', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key],
    );
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('Failed to rollback embedding schema transaction:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

export interface PendingExport {
  id: number;
  name: string;
  type: string;
  description: string | null;
  signature: string;
}

/** Exports without an embedding, most important first, so a first run is useful before it finishes. */
export async function pendingEmbeddings(pool: pg.Pool, limit: number): Promise<PendingExport[]> {
  const { rows } = await pool.query(
    `SELECT id, entity_name AS name, entity_type AS type, coalesce(description, generated_description) AS description, signature
       FROM codebase_exports WHERE embedding IS NULL ORDER BY priority_score DESC, id LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function countPendingEmbeddings(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM codebase_exports WHERE embedding IS NULL');
  return rows[0].n;
}

/** Stores `vectors` (pgvector text literals, `[0.1,0.2]`) on the exports `ids`. A row replaced meanwhile keeps its old id gone, so it is simply not updated. */
export async function storeEmbeddings(pool: pg.Pool, ids: number[], vectors: string[]): Promise<void> {
  if (!ids.length) return;
  await pool.query(
    `UPDATE codebase_exports e SET embedding = t.v::vector
       FROM unnest($1::int[], $2::text[]) AS t(id, v) WHERE e.id = t.id`,
    [ids, vectors],
  );
}
