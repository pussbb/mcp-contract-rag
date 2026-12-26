import type pg from 'pg';

export interface GraphqlRowRecord {
  path: string;
  kind: string;
  parent: string;
  name: string;
  type: string;
  op: string;
  line: number;
  description: string | null;
}

export interface GraphqlFileRecord {
  path: string;
  hash: string;
  size: number;
  mtime: number;
  rows: Omit<GraphqlRowRecord, 'path'>[];
}

export async function loadStoredGraphqlFiles(client: pg.PoolClient, service: string): Promise<Map<string, { hash: string; size: number | null; mtime: number | null }>> {
  const { rows } = await client.query('SELECT file_path, content_hash, size_bytes, mtime_ms FROM codebase_graphql_files WHERE service_name = $1', [service]);
  const num = (v: string | number | null) => (v === null ? null : Number(v));
  return new Map(rows.map((r) => [r.file_path, { hash: r.content_hash, size: num(r.size_bytes), mtime: num(r.mtime_ms) }]));
}

/** Replaces the rows of the source files `paths` (embedded `gql` templates). */
export async function replaceGraphqlRows(client: pg.PoolClient, service: string, paths: string[], rows: GraphqlRowRecord[]): Promise<void> {
  if (paths.length) await client.query('DELETE FROM codebase_graphql WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
  const BATCH = 5000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO codebase_graphql (service_name, file_path, kind, parent, name, type, op, line, description)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::int[], $9::text[])`,
      [service, part.map((r) => r.path), part.map((r) => r.kind), part.map((r) => r.parent), part.map((r) => r.name), part.map((r) => r.type), part.map((r) => r.op), part.map((r) => r.line), part.map((r) => r.description)],
    );
  }
}

/** Replaces the `.graphql` files `files` with their rows. */
export async function replaceGraphqlFiles(client: pg.PoolClient, service: string, files: GraphqlFileRecord[]): Promise<void> {
  if (!files.length) return;
  const paths = files.map((f) => f.path);
  await client.query('DELETE FROM codebase_graphql_files WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
  await client.query(
    `INSERT INTO codebase_graphql_files (service_name, file_path, content_hash, size_bytes, mtime_ms)
     SELECT $1, * FROM unnest($2::text[], $3::text[], $4::bigint[], $5::bigint[])`,
    [service, paths, files.map((f) => f.hash), files.map((f) => f.size), files.map((f) => f.mtime)],
  );
  await replaceGraphqlRows(client, service, paths, files.flatMap((f) => f.rows.map((r) => ({ path: f.path, ...r }))));
}

/** Deletes the rows of files that are gone: `livePaths` are all source and `.graphql` files that still exist. */
export async function pruneGraphql(client: pg.PoolClient, service: string, livePaths: string[]): Promise<void> {
  await client.query('DELETE FROM codebase_graphql WHERE service_name = $1 AND NOT (file_path = ANY($2))', [service, livePaths]);
  await client.query('DELETE FROM codebase_graphql_files WHERE service_name = $1 AND NOT (file_path = ANY($2))', [service, livePaths]);
}

export async function getGraphqlScanState(client: pg.PoolClient, service: string): Promise<string | null> {
  const { rows } = await client.query('SELECT value FROM codebase_meta WHERE key = $1', [`graphql_scan:${service}`]);
  return rows[0]?.value ?? null;
}

export async function setGraphqlScanState(client: pg.PoolClient, service: string, signature: string): Promise<void> {
  await client.query(
    `INSERT INTO codebase_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`graphql_scan:${service}`, signature],
  );
}

export interface GraphqlDefinition {
  service: string;
  kind: string;
  parent: string;
  name: string;
  type: string;
  description?: string;
  path: string;
  line: number;
}

export interface GraphqlUsage {
  service: string;
  kind: 'selection' | 'variable';
  name: string;
  operation: string;
  /** Dotted path of the parent fields in the operation (`proposals.items`), or the fragment's type. */
  fieldPath?: string;
  /** Declared type, for a variable. */
  type?: string;
  path: string;
  line: number;
}

/** Code that defines a type or field of a code-first schema: for a field, its resolver. */
export interface GraphqlImplementation {
  service: string;
  /** `Mutation.borrowBook`, or `Book` for a type. */
  name: string;
  path: string;
  line: number;
}

export interface GraphqlResult {
  definitions: GraphqlDefinition[];
  implementedIn: GraphqlImplementation[];
  /** When the name is a schema type: its fields. */
  fields: { name: string; type: string }[];
  usedIn: GraphqlUsage[];
  usedCount: number;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/**
 * Looks up a GraphQL name: a type, field, enum value, or operation variable. `Type.field` narrows definitions to that type.
 * Matches the exact name ignoring case; when nothing matches, names containing the text. Returns the schema definitions
 * the code that implements them in a code-first schema, and every operation that selects the field or declares the variable, with file and line.
 */
export async function searchGraphql(pool: pg.Pool, query: string, limit: number, service?: string, usageLimit = 50): Promise<GraphqlResult> {
  const dot = query.lastIndexOf('.');
  const parent = dot > 0 ? query.slice(0, dot) : null;
  const name = dot > 0 ? query.slice(dot + 1) : query;
  for (const exact of [true, false]) {
    const cond = exact ? 'lower(name) = lower($1)' : `name ILIKE $1`;
    const arg = exact ? name : `%${escapeLike(name)}%`;
    const base = [arg, service ?? null, parent];
    const { rows: defs } = await pool.query(
      `SELECT service_name, kind, parent, name, type, description, file_path, line FROM codebase_graphql
        WHERE ${cond} AND kind IN ('type', 'field', 'enum_value') AND ($2::text IS NULL OR service_name = $2)
          AND ($3::text IS NULL OR lower(parent) = lower($3))
        ORDER BY (kind = 'type') DESC, service_name, parent, name LIMIT $4`,
      [...base, limit],
    );
    const { rows: used, rowCount } = await pool.query(
      `SELECT service_name, kind, name, op, parent, type, file_path, line, count(*) OVER () AS total FROM codebase_graphql
        WHERE ${cond} AND kind IN ('selection', 'variable') AND ($2::text IS NULL OR service_name = $2)
        ORDER BY service_name, file_path, line LIMIT $3`,
      [arg, service ?? null, usageLimit],
    );
    // A resolver whose type is imported names the file (`type`) and constant (`op`) of the ref. Behind a re-export the file differs, so the constant alone decides.
    const { rows: impl } = await pool.query(
      `SELECT * FROM (
         SELECT r.service_name, r.kind, r.name, r.file_path, r.line,
                CASE WHEN r.op = '' OR r.kind = 'code_type' THEN r.parent
                     ELSE COALESCE((SELECT t.name FROM codebase_graphql t
                                     WHERE t.service_name = r.service_name AND t.kind = 'code_type' AND t.op = r.op
                                     ORDER BY (t.file_path = r.type) DESC, t.file_path LIMIT 1), '') END AS parent
           FROM codebase_graphql r
          WHERE ${cond} AND r.kind IN ('code_type', 'resolver') AND ($2::text IS NULL OR r.service_name = $2)) x
        WHERE $3::text IS NULL OR lower(parent) = lower($3)
        ORDER BY (kind = 'code_type') DESC, service_name, parent, name, file_path, line LIMIT $4`,
      [...base, limit],
    );
    if (!defs.length && !rowCount && !impl.length) continue;
    const typeDef = defs.find((d) => d.kind === 'type' && d.name.toLowerCase() === name.toLowerCase());
    const { rows: fields } = typeDef
      ? await pool.query(`SELECT name, type FROM codebase_graphql WHERE service_name = $1 AND kind IN ('field', 'enum_value') AND parent = $2 ORDER BY line LIMIT 200`, [typeDef.service_name, typeDef.name])
      : { rows: [] };
    return {
      definitions: defs.map((d) => ({ service: d.service_name, kind: d.kind, parent: d.parent, name: d.name, type: d.type, ...(d.description ? { description: d.description } : {}), path: d.file_path, line: d.line })),
      implementedIn: impl.map((i) => ({ service: i.service_name, name: i.parent ? `${i.parent}.${i.name}` : i.name, path: i.file_path, line: i.line })),
      fields,
      usedIn: used.map((u) => ({ service: u.service_name, kind: u.kind, name: u.name, operation: u.op, ...(u.parent ? { fieldPath: u.parent } : {}), ...(u.type ? { type: u.type } : {}), path: u.file_path, line: u.line })),
      usedCount: used.length ? Number(used[0].total) : 0,
    };
  }
  return { definitions: [], implementedIn: [], fields: [], usedIn: [], usedCount: 0 };
}
