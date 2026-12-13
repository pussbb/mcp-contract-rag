import type pg from 'pg';

export interface TranslationFileRecord {
  path: string;
  locale: string;
  namespace: string;
  hash: string;
  size: number;
  mtime: number;
  entries: { key: string; value: string }[];
}

export interface StoredTranslationFile {
  hash: string;
  size: number | null;
  mtime: number | null;
}

export interface TranslationUsageRecord {
  path: string;
  key: string;
  line: number;
  dynamic: boolean;
}

export async function loadStoredTranslationFiles(client: pg.PoolClient, service: string): Promise<Map<string, StoredTranslationFile>> {
  const { rows } = await client.query(
    'SELECT file_path, content_hash, size_bytes, mtime_ms FROM codebase_translation_files WHERE service_name = $1',
    [service],
  );
  const num = (v: string | number | null) => (v === null ? null : Number(v));
  return new Map(rows.map((r) => [r.file_path, { hash: r.content_hash, size: num(r.size_bytes), mtime: num(r.mtime_ms) }]));
}

/** Deleting a locale file cascades to its translations. */
export async function deleteTranslationFiles(client: pg.PoolClient, service: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  await client.query('DELETE FROM codebase_translation_files WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
}

/** Replaces the locale files `files` and all their keys. */
export async function replaceTranslationFiles(client: pg.PoolClient, service: string, files: TranslationFileRecord[]): Promise<void> {
  if (!files.length) return;
  await deleteTranslationFiles(client, service, files.map((f) => f.path));
  await client.query(
    `INSERT INTO codebase_translation_files (service_name, file_path, locale, namespace, content_hash, size_bytes, mtime_ms)
     SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::bigint[])`,
    [service, files.map((f) => f.path), files.map((f) => f.locale), files.map((f) => f.namespace), files.map((f) => f.hash), files.map((f) => f.size), files.map((f) => f.mtime)],
  );
  const rows = files.flatMap((f) => f.entries.map((e) => ({ path: f.path, locale: f.locale, namespace: f.namespace, ...e })));
  const BATCH = 5000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO codebase_translations (service_name, file_path, locale, namespace, key, value)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) ON CONFLICT DO NOTHING`,
      [service, part.map((r) => r.path), part.map((r) => r.locale), part.map((r) => r.namespace), part.map((r) => r.key), part.map((r) => r.value)],
    );
  }
}

/** Replaces the key usages of the source files `paths`. */
export async function replaceTranslationUsage(client: pg.PoolClient, service: string, paths: string[], rows: TranslationUsageRecord[]): Promise<void> {
  if (paths.length) {
    await client.query('DELETE FROM codebase_translation_usage WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
  }
  const BATCH = 5000;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO codebase_translation_usage (service_name, file_path, key, line, dynamic)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::int[], $5::bool[]) ON CONFLICT DO NOTHING`,
      [service, part.map((r) => r.path), part.map((r) => r.key), part.map((r) => r.line), part.map((r) => r.dynamic)],
    );
  }
}

/** Remembers what the usage scan of a service was run with (see `usageScanSignature`), so a changed setting triggers a rescan. */
export async function getUsageScanState(client: pg.PoolClient, service: string): Promise<string | null> {
  const { rows } = await client.query('SELECT value FROM codebase_meta WHERE key = $1', [`translation_scan:${service}`]);
  return rows[0]?.value ?? null;
}

export async function setUsageScanState(client: pg.PoolClient, service: string, signature: string): Promise<void> {
  await client.query(
    `INSERT INTO codebase_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`translation_scan:${service}`, signature],
  );
}

export interface TranslationHit {
  service: string;
  key: string;
  namespace: string;
  /** Text per locale. */
  values: Record<string, string>;
  /** Locales of the service that have no text for this key. */
  missingIn: string[];
  /** Locale files that define the key. */
  files: string[];
  usedIn: { path: string; line: number; dynamic?: boolean }[];
  usedCount: number;
}

export interface UnresolvedKey {
  service: string;
  key: string;
  usedIn: { path: string; line: number }[];
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/**
 * Finds translations by key or by visible text (case-insensitive substring in both). Exact key matches come first,
 * then key prefixes, key substrings, and text matches. Each hit lists every language's text and the source lines using
 * the key. Keys used in code but defined in no locale file are returned separately.
 */
export async function searchTranslations(
  pool: pg.Pool,
  query: string,
  limit: number,
  service?: string,
  usageLimit = 10,
): Promise<{ hits: TranslationHit[]; unresolved: UnresolvedKey[] }> {
  const like = `%${escapeLike(query)}%`;
  const params = [query, like, `${escapeLike(query)}%`, service ?? null, limit];
  const { rows: keys } = await pool.query(
    `SELECT service_name, namespace, key, min(CASE
              WHEN lower(key) = lower($1) THEN 0
              WHEN key ILIKE $3 THEN 1
              WHEN key ILIKE $2 THEN 2
              WHEN lower(value) = lower($1) THEN 3
              ELSE 4 END) AS rank
       FROM codebase_translations
      WHERE ($4::text IS NULL OR service_name = $4) AND (key ILIKE $2 OR value ILIKE $2)
      GROUP BY service_name, namespace, key
      ORDER BY rank, length(key), key
      LIMIT $5`,
    params,
  );
  const hits: TranslationHit[] = [];
  if (keys.length) {
    const services = [...new Set<string>(keys.map((k) => k.service_name))];
    const [{ rows: values }, { rows: locales }] = await Promise.all([
      pool.query(
        `SELECT t.service_name, t.namespace, t.key, t.locale, t.value, t.file_path
           FROM codebase_translations t
           JOIN unnest($1::text[], $2::text[], $3::text[]) AS k(s, n, k) ON t.service_name = k.s AND t.namespace = k.n AND t.key = k.k
          ORDER BY t.locale`,
        [keys.map((k) => k.service_name), keys.map((k) => k.namespace), keys.map((k) => k.key)],
      ),
      pool.query(
        `SELECT DISTINCT service_name, namespace, locale FROM codebase_translation_files WHERE service_name = ANY($1)`,
        [services],
      ),
    ]);
    const usage = await usageOf(pool, keys.map((k) => ({ service: k.service_name, namespace: k.namespace, key: k.key })), usageLimit);
    for (const k of keys) {
      const mine = values.filter((v) => v.service_name === k.service_name && v.namespace === k.namespace && v.key === k.key);
      const have = new Set<string>(mine.map((v) => v.locale));
      const known: string[] = locales.filter((l) => l.service_name === k.service_name && l.namespace === k.namespace).map((l) => l.locale);
      const u = usage.get(`${k.service_name}\u0000${k.namespace}\u0000${k.key}`) ?? { rows: [], count: 0 };
      hits.push({
        service: k.service_name,
        key: k.key,
        namespace: k.namespace,
        values: Object.fromEntries(mine.map((v) => [v.locale, v.value])),
        missingIn: known.filter((l) => !have.has(l)),
        files: [...new Set<string>(mine.map((v) => v.file_path))],
        usedIn: u.rows,
        usedCount: u.count,
      });
    }
  }

  // Keys requested in code that no locale file defines (typos, or keys not added yet).
  const { rows: used } = await pool.query(
    `SELECT u.service_name, u.key, u.file_path, u.line
       FROM codebase_translation_usage u
      WHERE ($1::text IS NULL OR u.service_name = $1) AND NOT u.dynamic AND u.key ILIKE $2
        AND NOT EXISTS (SELECT 1 FROM codebase_translations t
                         WHERE t.service_name = u.service_name AND (t.key = u.key OR t.namespace || ':' || t.key = u.key))
      ORDER BY u.key, u.file_path, u.line
      LIMIT 200`,
    [service ?? null, like],
  );
  const unresolved = new Map<string, UnresolvedKey>();
  for (const r of used) {
    const id = `${r.service_name}\u0000${r.key}`;
    const entry: UnresolvedKey = unresolved.get(id) ?? { service: r.service_name, key: r.key, usedIn: [] };
    if (entry.usedIn.length < usageLimit) entry.usedIn.push({ path: r.file_path, line: r.line });
    unresolved.set(id, entry);
  }
  return { hits, unresolved: [...unresolved.values()].slice(0, limit) };
}

/** Usage lines per key: exact (also with a `namespace:` prefix) and dynamic usages whose fixed prefix the key starts with. */
async function usageOf(
  pool: pg.Pool,
  keys: { service: string; namespace: string; key: string }[],
  perKey: number,
): Promise<Map<string, { rows: { path: string; line: number; dynamic?: boolean }[]; count: number }>> {
  const { rows } = await pool.query(
    `SELECT k.s, k.n, k.k, u.file_path, u.line, u.dynamic
       FROM unnest($1::text[], $2::text[], $3::text[]) AS k(s, n, k)
       JOIN codebase_translation_usage u ON u.service_name = k.s
        AND (u.key = k.k OR u.key = k.n || ':' || k.k OR (u.dynamic AND starts_with(k.k, u.key)))
      ORDER BY u.dynamic, u.file_path, u.line`,
    [keys.map((k) => k.service), keys.map((k) => k.namespace), keys.map((k) => k.key)],
  );
  const out = new Map<string, { rows: { path: string; line: number; dynamic?: boolean }[]; count: number }>();
  for (const r of rows) {
    const id = `${r.s}\u0000${r.n}\u0000${r.k}`;
    const entry = out.get(id) ?? { rows: [], count: 0 };
    entry.count++;
    if (entry.rows.length < perKey) entry.rows.push({ path: r.file_path, line: r.line, ...(r.dynamic ? { dynamic: true } : {}) });
    out.set(id, entry);
  }
  return out;
}
