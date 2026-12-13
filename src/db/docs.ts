import type pg from 'pg';

export interface DocRecord {
  service: string;
  path: string;
  name: string;
  hash: string;
  content: string;
  language: string;
  size: number;
  mtime: number;
  folderMultiplier: number;
}

export interface StoredDoc {
  hash: string;
  size: number | null;
  mtime: number | null;
}

export interface SearchResult {
  service: string;
  path: string;
  name: string;
  content: string;
  /** Matching fragments of the content, marked with ts_headline. */
  snippet: string;
  language: string;
  rank: number;
}

/** Load stored document metadata for a service. */
export async function loadStoredDocs(client: pg.PoolClient, service: string): Promise<Map<string, StoredDoc>> {
  const { rows } = await client.query(
    'SELECT file_path, content_hash, size_bytes, mtime_ms FROM codebase_docs WHERE service_name = $1',
    [service],
  );
  const num = (v: string | number | null) => (v === null ? null : Number(v));
  return new Map(rows.map((r) => [r.file_path, { hash: r.content_hash, size: num(r.size_bytes), mtime: num(r.mtime_ms) }]));
}

/** Upsert document records. */
export async function upsertDocs(client: pg.PoolClient, service: string, docs: DocRecord[]): Promise<void> {
  if (!docs.length) return;
  await client.query(
    `INSERT INTO codebase_docs (service_name, file_path, file_name, content_hash, content, language, size_bytes, mtime_ms, folder_multiplier)
     SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::int[])
     ON CONFLICT (service_name, file_path) DO UPDATE
        SET content_hash = EXCLUDED.content_hash, content = EXCLUDED.content,
            size_bytes = EXCLUDED.size_bytes, mtime_ms = EXCLUDED.mtime_ms,
            folder_multiplier = EXCLUDED.folder_multiplier, updated_at = NOW()`,
    [
      service,
      docs.map((d) => d.path),
      docs.map((d) => d.name),
      docs.map((d) => d.hash),
      docs.map((d) => d.content),
      docs.map((d) => d.language),
      docs.map((d) => d.size),
      docs.map((d) => d.mtime),
      docs.map((d) => d.folderMultiplier),
    ],
  );
}

/** Delete documents that no longer exist. */
export async function deleteDocs(client: pg.PoolClient, service: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  await client.query('DELETE FROM codebase_docs WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
}

/** Words of a free-text query, lowercased; only letters and digits, so they are safe inside a tsquery. */
export function queryWords(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter((w) => w.length >= 2);
}

/**
 * Full-text search of documents. Every word is a prefix match, because stemming alone misses related
 * forms ("architected" stems to `architect`, "architecture" to `architectur`). All words must match;
 * when that finds nothing, any word may match and the rank orders the results.
 */
export async function searchDocs(
  pool: pg.Pool,
  query: string,
  limit: number,
  service?: string,
): Promise<SearchResult[]> {
  const words = queryWords(query);
  if (!words.length) return [];
  const all = await searchDocsWith(pool, words.map((w) => `${w}:*`).join(' & '), limit, service);
  if (all.length || words.length === 1) return all;
  return searchDocsWith(pool, words.map((w) => `${w}:*`).join(' | '), limit, service);
}

async function searchDocsWith(pool: pg.Pool, tsquery: string, limit: number, service?: string): Promise<SearchResult[]> {
  const params: (string | number)[] = [tsquery];
  const conditions = [
    `to_tsvector('english', content) @@ to_tsquery('english', $1)`,
  ];

  if (service) {
    params.push(service);
    conditions.push(`service_name = $${params.length}`);
  }

  params.push(limit);
  const limitParam = params.length;

  // ts_headline is costly on long documents, so it runs only on the rows that survive the LIMIT.
  const sql = `
    SELECT t.*, ts_headline('english', t.content, to_tsquery('english', $1),
                            'MaxFragments=2, MaxWords=35, MinWords=12, FragmentDelimiter=" … "') AS snippet
    FROM (
      SELECT service_name, file_path, file_name, content, language,
             ts_rank(to_tsvector('english', content), to_tsquery('english', $1)) * COALESCE(folder_multiplier, 1) AS rank
      FROM codebase_docs
      WHERE ${conditions.join(' AND ')}
      ORDER BY rank DESC
      LIMIT $${limitParam}
    ) t
    ORDER BY t.rank DESC
  `;

  const { rows } = await pool.query(sql, params);
  return rows.map((r) => ({
    service: r.service_name,
    path: r.file_path,
    name: r.file_name,
    content: r.content,
    snippet: r.snippet,
    language: r.language,
    rank: Number(r.rank),
  }));
}
