import type pg from 'pg';
import type { ApiFacts, EndpointRecord, ModelRecord } from '../parser/api.js';

export async function loadApiFacts(client: pg.PoolClient, service: string): Promise<Map<string, ApiFacts>> {
  const { rows } = await client.query('SELECT file_path, facts FROM codebase_api_facts WHERE service_name = $1', [service]);
  return new Map(rows.map((r) => [r.file_path, r.facts as ApiFacts]));
}

/** Stores the facts of `paths` (replacing earlier ones); a path without facts has its row removed. */
export async function replaceApiFacts(client: pg.PoolClient, service: string, paths: string[], facts: Map<string, ApiFacts>): Promise<void> {
  if (paths.length) await client.query('DELETE FROM codebase_api_facts WHERE service_name = $1 AND file_path = ANY($2)', [service, paths]);
  const keep = paths.filter((p) => facts.has(p));
  if (!keep.length) return;
  await client.query(
    `INSERT INTO codebase_api_facts (service_name, file_path, facts)
     SELECT $1, p, f::jsonb FROM unnest($2::text[], $3::text[]) AS t(p, f)`,
    [service, keep, keep.map((p) => JSON.stringify(facts.get(p)))],
  );
}

/** Replaces all endpoints and models of a service. */
export async function replaceApiEndpoints(client: pg.PoolClient, service: string, endpoints: EndpointRecord[], models: ModelRecord[]): Promise<void> {
  await client.query('DELETE FROM codebase_api_endpoints WHERE service_name = $1', [service]);
  await client.query('DELETE FROM codebase_api_models WHERE service_name = $1', [service]);
  const BATCH = 2000;
  for (let i = 0; i < endpoints.length; i += BATCH) {
    const part = endpoints.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO codebase_api_endpoints (service_name, file_path, line, method, route, summary, description, tags, deprecated, handler, params, body_model, response_model, status_code, dependencies, extra, mounted)
       SELECT $1, p, l, m, r, s, d, COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(t::jsonb) x), '{}'), dep, h, pa::jsonb, bm, rm, sc,
              COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(ds::jsonb) x), '{}'), ex, mo
         FROM unnest($2::text[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::bool[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::bool[])
              AS x(p, l, m, r, s, d, t, dep, h, pa, bm, rm, sc, ds, ex, mo)`,
      [
        service, part.map((e) => e.path), part.map((e) => e.line), part.map((e) => e.method), part.map((e) => e.route), part.map((e) => e.summary), part.map((e) => e.description),
        part.map((e) => JSON.stringify(e.tags)), part.map((e) => e.deprecated), part.map((e) => e.handler), part.map((e) => JSON.stringify(e.params)),
        part.map((e) => e.bodyModel), part.map((e) => e.responseModel), part.map((e) => e.statusCode), part.map((e) => JSON.stringify(e.dependencies)), part.map((e) => e.extra), part.map((e) => e.mounted),
      ],
    );
  }
  for (let i = 0; i < models.length; i += BATCH) {
    const part = models.slice(i, i + BATCH);
    await client.query(
      `INSERT INTO codebase_api_models (service_name, file_path, name, line, description, bases, fields)
       SELECT $1, p, n, l, d, COALESCE((SELECT array_agg(x) FROM jsonb_array_elements_text(b::jsonb) x), '{}'), f::jsonb
         FROM unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::text[], $7::text[]) AS x(p, n, l, d, b, f)`,
      [service, part.map((m) => m.path), part.map((m) => m.name), part.map((m) => m.line), part.map((m) => m.description), part.map((m) => JSON.stringify(m.bases)), part.map((m) => JSON.stringify(m.fields))],
    );
  }
}

export async function getApiScanState(client: pg.PoolClient, service: string): Promise<string | null> {
  const { rows } = await client.query('SELECT value FROM codebase_meta WHERE key = $1', [`api_scan:${service}`]);
  return rows[0]?.value ?? null;
}

export async function setApiScanState(client: pg.PoolClient, service: string, signature: string): Promise<void> {
  await client.query(
    `INSERT INTO codebase_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`api_scan:${service}`, signature],
  );
}

export interface EndpointHit {
  service: string;
  method: string;
  route: string;
  summary?: string;
  description?: string;
  tags: string[];
  deprecated?: boolean;
  handler: string;
  path: string;
  line: number;
  params: { name: string; in: string; type?: string; description?: string; required: boolean }[];
  dependencies: string[];
  statusCode?: string;
  mounted?: false;
  /** `openapi_extra=...` source, for handlers that read parameters by hand. */
  extra?: string;
  requestModel?: ModelView;
  responseModel?: ModelView;
}

export interface ModelView {
  name: string;
  path: string;
  line: number;
  fields: { name: string; type: string | null; description: string | null; required: boolean }[];
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

/**
 * Finds endpoints by route (`/v3/admin/customers`, `customers/{id}`; an optional leading method `POST /x`), handler name,
 * summary/description/tag text, a parameter name (`authtoken`) or a field of the request model. Ranked: exact route, route
 * prefix, route part, handler, parameter or field, then text.
 */
export async function searchEndpoints(pool: pg.Pool, query: string, limit: number, service?: string): Promise<{ hits: EndpointHit[]; total: number }> {
  const m = /^(GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD|ANY)\s+(.+)$/i.exec(query.trim());
  const method = m ? m[1]!.toUpperCase() : null;
  // Routes are stored with `{id}`; accept the `<int:id>` that Flask and Django sources use.
  const q = (m ? m[2]! : query).trim().replace(/<(?:[^<>:]+:)?(\w+)>/g, '{$1}');
  const like = `%${escapeLike(q)}%`;
  const { rows } = await pool.query(
    `SELECT e.*, count(*) OVER () AS total,
            CASE WHEN lower(route) = lower($1) THEN 0
                 WHEN route ILIKE $3 THEN 1
                 WHEN route ILIKE $2 THEN 2
                 WHEN lower(handler) = lower($1) THEN 3
                 WHEN handler ILIKE $2 THEN 4
                 WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE lower(p->>'name') = lower($1)) THEN 5
                 WHEN EXISTS (SELECT 1 FROM codebase_api_models mo WHERE mo.service_name = e.service_name AND mo.name = e.body_model
                                 AND jsonb_path_exists(mo.fields, '$[*] ? (@.name == $n)', jsonb_build_object('n', $1::text))) THEN 5
                 ELSE 6 END AS rank
       FROM codebase_api_endpoints e
      WHERE ($4::text IS NULL OR service_name = $4) AND ($5::text IS NULL OR method IN ($5, 'ANY'))
        AND (route ILIKE $2 OR handler ILIKE $2 OR summary ILIKE $2 OR description ILIKE $2 OR extra ILIKE $2
             OR EXISTS (SELECT 1 FROM unnest(tags) t WHERE t ILIKE $2)
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(params) p WHERE lower(p->>'name') = lower($1))
             OR EXISTS (SELECT 1 FROM codebase_api_models mo WHERE mo.service_name = e.service_name AND mo.name = e.body_model
                          AND jsonb_path_exists(mo.fields, '$[*] ? (@.name == $n)', jsonb_build_object('n', $1::text))))
      ORDER BY rank, length(route), route, method
      LIMIT $6`,
    [q, like, `${escapeLike(q)}%`, service ?? null, method, limit],
  );
  if (!rows.length) return { hits: [], total: 0 };
  const names = [...new Set(rows.flatMap((r) => [r.body_model, r.response_model]).filter(Boolean))];
  const { rows: models } = names.length
    ? await pool.query('SELECT service_name, file_path, name, line, fields FROM codebase_api_models WHERE name = ANY($1) AND service_name = ANY($2)', [names, [...new Set(rows.map((r) => r.service_name))]])
    : { rows: [] };
  const view = (service: string, name: string | null): ModelView | undefined => {
    const row = name ? models.find((x) => x.service_name === service && x.name === name) : undefined;
    return row ? { name: row.name, path: row.file_path, line: row.line, fields: row.fields } : undefined;
  };
  const hits = rows.map((r): EndpointHit => ({
    service: r.service_name, method: r.method, route: r.route,
    ...(r.summary ? { summary: r.summary } : {}), ...(r.description ? { description: r.description } : {}),
    tags: r.tags, ...(r.deprecated ? { deprecated: true } : {}), handler: r.handler, path: r.file_path, line: r.line,
    params: r.params, dependencies: r.dependencies, ...(r.status_code ? { statusCode: r.status_code } : {}),
    ...(r.mounted ? {} : { mounted: false as const }), ...(r.extra ? { extra: r.extra } : {}),
    ...(view(r.service_name, r.body_model) ? { requestModel: view(r.service_name, r.body_model)! } : {}),
    ...(view(r.service_name, r.response_model) ? { responseModel: view(r.service_name, r.response_model)! } : {}),
  }));
  return { hits, total: Number(rows[0].total) };
}
