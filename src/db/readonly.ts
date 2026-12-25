import type pg from 'pg';
import Cursor from 'pg-cursor';

export interface ReadOnlyLimits {
  maxRows: number;
  timeoutMs: number;
}

export interface ReadOnlyResult {
  rows: Record<string, unknown>[];
  /** True when the query had more rows than `maxRows`. */
  truncated: boolean;
}

/** Removes leading whitespace, comments and parentheses, to see which statement a query really is. */
const stripLeading = (sql: string): string => sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/, '');

/**
 * Statements that read. A read-only transaction already blocks writes, but not everything with side effects:
 * `COPY ... TO PROGRAM` runs in one, and `COMMIT` or `SET` would end or change it.
 */
export const isReadStatement = (sql: string): boolean => /^(select|with|values|table|show|explain)\b/i.test(stripLeading(sql));

/**
 * Runs one statement in a READ ONLY transaction with a statement timeout and a row cap, then rolls back.
 * The cursor uses the extended protocol, which refuses several statements in one string.
 */
export async function readOnlyQuery(pool: pg.Pool, sql: string, params: unknown[], { maxRows, timeoutMs }: ReadOnlyLimits): Promise<ReadOnlyResult> {
  if (!isReadStatement(sql)) throw new Error('Only a single SELECT, WITH, VALUES, TABLE, SHOW or EXPLAIN statement is allowed');
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SELECT set_config('statement_timeout', $1, true)`, [String(Math.trunc(timeoutMs))]);
    const cursor = client.query(new Cursor<Record<string, unknown>>(sql, params));
    const rows = await cursor.read(maxRows + 1);
    await cursor.close();
    return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
  } finally {
    await client.query('ROLLBACK').catch((err: Error) => void (failure = err));
    client.release(failure); // a connection that cannot roll back is discarded
  }
}

export interface ColumnRow {
  table: string;
  kind: string;
  columns: string[];
}

/** Tables and views of a database with `name type` per column, without the system schemas. `filter` matches part of `schema.table`. */
export async function describeTables(pool: pg.Pool, filter: string | undefined, limits: ReadOnlyLimits): Promise<ReadOnlyResult> {
  return readOnlyQuery(
    pool,
    `SELECT n.nspname || '.' || c.relname AS "table",
            CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'table' END AS kind,
            array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END ORDER BY a.attnum) AS columns
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE c.relkind IN ('r', 'p', 'v', 'm') AND NOT c.relispartition
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
        AND ($1::text IS NULL OR strpos(lower(n.nspname || '.' || c.relname), lower($1)) > 0)
      GROUP BY n.nspname, c.relname, c.relkind
      ORDER BY n.nspname, c.relname`,
    [filter ?? null],
    limits,
  );
}
