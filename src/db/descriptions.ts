import type pg from 'pg';
import { inTransaction } from './transaction.js';

/** An export without a doc comment and without a generated description. */
export interface UndescribedExport {
  service: string;
  path: string;
  name: string;
  /** Hash of the indexed file, to notice that it changed in the meantime. */
  fileHash: string;
}

export interface GeneratedDescription extends UndescribedExport {
  sourceHash: string;
  description: string;
  model: string;
}

/** Exports to describe, most important first, so that a run that is stopped early has done the useful part. */
export async function undescribedExports(pool: pg.Pool, services: string[], types: string[]): Promise<UndescribedExport[]> {
  const { rows } = await pool.query(
    `SELECT e.service_name AS service, e.file_path AS path, e.entity_name AS name, f.content_hash AS "fileHash"
       FROM codebase_exports e JOIN codebase_files f ON f.service_name = e.service_name AND f.file_path = e.file_path
      WHERE coalesce(e.description, '') = '' AND e.generated_description IS NULL AND e.service_name = ANY($1) AND e.entity_type = ANY($2)
      ORDER BY e.priority_score DESC, e.id`,
    [services, types],
  );
  return rows;
}

/** Whether `embeddings` was ever enabled here: only then do the exports have a vector that a new description outdates. */
async function resetVectors(client: pg.PoolClient): Promise<string> {
  const { rows } = await client.query(`SELECT 1 FROM pg_attribute WHERE attrelid = 'codebase_exports'::regclass AND attname = 'embedding' AND NOT attisdropped`);
  return rows.length ? ', embedding = NULL' : '';
}

/** Stores descriptions for reuse and shows them on their exports, unless the file changed since it was read. */
export async function storeGeneratedDescriptions(pool: pg.Pool, rows: GeneratedDescription[]): Promise<void> {
  if (!rows.length) return;
  const keys = [rows.map((r) => r.service), rows.map((r) => r.path), rows.map((r) => r.name)];
  await inTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO codebase_generated_descriptions (service_name, file_path, entity_name, source_hash, description, model)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
       ON CONFLICT (service_name, file_path, entity_name) DO UPDATE
         SET source_hash = EXCLUDED.source_hash, description = EXCLUDED.description, model = EXCLUDED.model, created_at = now()`,
      [...keys, rows.map((r) => r.sourceHash), rows.map((r) => r.description), rows.map((r) => r.model)],
    );
    await client.query(
      `UPDATE codebase_exports e SET generated_description = t.d${await resetVectors(client)}
         FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(s, p, n, d, h)
         JOIN codebase_files f ON f.service_name = t.s AND f.file_path = t.p AND f.content_hash = t.h
        WHERE e.service_name = t.s AND e.file_path = t.p AND e.entity_name = t.n AND coalesce(e.description, '') = ''`,
      [...keys, rows.map((r) => r.description), rows.map((r) => r.fileHash)],
    );
  });
}

/**
 * Gives freshly indexed exports of `paths` their generated description back when their code is still the same.
 * `hashOf` returns the hash of the current code, or null when the file no longer defines the name.
 */
export async function restoreGeneratedDescriptions(client: pg.PoolClient, service: string, paths: string[], hashOf: (path: string, name: string) => string | null): Promise<void> {
  if (!paths.length) return;
  const { rows } = await client.query<{ path: string; name: string; hash: string }>(
    'SELECT file_path AS path, entity_name AS name, source_hash AS hash FROM codebase_generated_descriptions WHERE service_name = $1 AND file_path = ANY($2)',
    [service, paths],
  );
  const same = rows.filter((r) => hashOf(r.path, r.name) === r.hash);
  if (!same.length) return;
  await client.query(
    `UPDATE codebase_exports e SET generated_description = g.description
       FROM unnest($2::text[], $3::text[]) AS t(p, n)
       JOIN codebase_generated_descriptions g ON g.service_name = $1 AND g.file_path = t.p AND g.entity_name = t.n
      WHERE e.service_name = $1 AND e.file_path = t.p AND e.entity_name = t.n AND coalesce(e.description, '') = ''`,
    [service, same.map((r) => r.path), same.map((r) => r.name)],
  );
}

/** Forgets the stored descriptions of exports that no longer exist in `services`. */
export async function pruneGeneratedDescriptions(pool: pg.Pool, services: string[]): Promise<void> {
  await pool.query(
    `DELETE FROM codebase_generated_descriptions g WHERE g.service_name = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM codebase_exports e WHERE e.service_name = g.service_name AND e.file_path = g.file_path AND e.entity_name = g.entity_name)`,
    [services],
  );
}

/** Removes every generated description of `services` (null: of all) and returns how many there were. */
export async function clearGeneratedDescriptions(pool: pg.Pool, services: string[] | null): Promise<number> {
  return inTransaction(pool, async (client) => {
    await client.query(
      `UPDATE codebase_exports SET generated_description = NULL${await resetVectors(client)}
        WHERE generated_description IS NOT NULL AND ($1::text[] IS NULL OR service_name = ANY($1))`,
      [services],
    );
    const { rowCount } = await client.query('DELETE FROM codebase_generated_descriptions WHERE $1::text[] IS NULL OR service_name = ANY($1)', [services]);
    return rowCount ?? 0;
  });
}
