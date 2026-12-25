import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { config } from '../config.js';
import { logError } from '../log.js';
import { databasePath } from '../paths.js';
import { ensureEmbeddingSchema } from './embeddings.js';

/** Bump when database/schema.sql changes; the file is idempotent and re-applied on mismatch. */
const SCHEMA_VERSION = 13;

/** All tables live in `database.schema`; unqualified names resolve through search_path. */
export function createPool(): pg.Pool {
  return new pg.Pool({
    connectionString: config.database.url,
    max: config.database.poolSize,
    options: `-c search_path=${config.database.schema},public -c pg_trgm.word_similarity_threshold=${config.search.fuzzy.minSimilarity}`,
  });
}

/** Small pool for a database of the project itself (`databases` in the YAML). It connects on first use and gives up quickly. */
export function createExternalPool(name: string, connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000, application_name: 'contract-rag' });
  // Without a listener, a connection that drops while idle would end the process.
  pool.on('error', (err) => logError(`database ${name}: idle connection lost`, err));
  return pool;
}

/** Rejects when the database cannot be reached. */
export async function ping(pool: pg.Pool): Promise<void> {
  await pool.query('SELECT 1');
}

/** Drops a throwaway index schema with everything in it. The name is passed explicitly, never taken from the config. */
export async function dropSchema(pool: pg.Pool, name: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`not a plain schema name: ${name}`);
  await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
}

export async function ensureSchema(pool: pg.Pool): Promise<void> {
  await applySchema(pool);
  if (!config.embeddings.enabled) return;
  try {
    await ensureEmbeddingSchema(pool);
  } catch (err) {
    // Semantic search is an extra: without pgvector the server and the indexer still run on keywords.
    logError('embeddings unavailable, continuing with keyword search only', err);
  }
}

async function applySchema(pool: pg.Pool): Promise<void> {
  const ns = config.database.schema;
  const meta = await pool.query(`SELECT to_regclass($1) AS t`, [`${ns}.codebase_meta`]);
  if (meta.rows[0].t) {
    const { rows } = await pool.query(`SELECT value FROM codebase_meta WHERE key = 'schema_version'`);
    if (rows[0] && Number(rows[0].value) >= SCHEMA_VERSION) return;
  }
  const ddl = await readFile(databasePath('schema.sql'), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(7340120)');
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${ns}"`);
    await client.query(ddl);
    await client.query(
      `INSERT INTO codebase_meta (key, value) VALUES ('schema_version', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [String(SCHEMA_VERSION)],
    );
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('Failed to rollback schema transaction:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}
