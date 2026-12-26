import type pg from 'pg';
import { config } from '../config.js';
import { logError } from '../log.js';
import { streamRows } from './stream.js';

export interface Contract {
  id: number;
  service: string;
  language: string;
  path: string;
  name: string;
  type: string;
  signature: string;
  description: string | null;
  /** Written by a model (`contract-rag enrich`); only set when there is no `description`. */
  generatedDescription?: string | null;
  usedBy: number;
  /** Other `service:path` locations of an export with the same name and signature, set by `collapseDuplicates`. */
  alsoIn?: string[];
}

const STOPWORDS = new Set([
  'the', 'for', 'and', 'with', 'from', 'that', 'this', 'into', 'how', 'use', 'add', 'fix', 'make', 'create',
  'update', 'change', 'implement', 'need', 'want', 'please', 'should', 'would', 'could', 'can', 'you', 'our',
  'are', 'was', 'not', 'new', 'when', 'what', 'why', 'where', 'there',
  'is', 'to', 'of', 'in', 'on', 'at', 'by', 'an', 'or', 'it', 'do', 'we', 'my', 'me', 'be', 'as', 'if', 'so',
]);

const MAX_TOKENS = 8;

/** Splits camelCase / PascalCase / snake_case / kebab-case words into lowercase parts. */
const splitIdentifier = (word: string): string[] =>
  word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Query words broken into identifier parts: `getUserById` -> get, user. Stopwords are dropped.
 * Two-letter parts (`id`, `db`) match almost every signature, so they are skipped whenever a longer
 * token exists; a query made only of short parts (`db`) keeps them.
 */
export function tokenize(query: string): string[] {
  const parts = [...new Set(query.split(/\s+/).flatMap(splitIdentifier).filter((t) => t.length >= 2 && !STOPWORDS.has(t)))];
  const long = parts.filter((t) => t.length >= 3);
  return (long.length ? long : parts).slice(0, MAX_TOKENS);
}

/**
 * Whole identifiers in the query (`getUserById`, `get_user_by_id`), normalized to lowercase without
 * separators, so they can be compared with a normalized entity name. Plain words are not identifiers.
 */
export function identifiers(query: string): string[] {
  const out = query
    .split(/[^A-Za-z0-9_-]+/)
    .filter((w) => splitIdentifier(w).length > 1)
    .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, ''))
    .filter((w) => w.length >= 4);
  return [...new Set(out)].slice(0, MAX_TOKENS);
}

const escapeLikePattern = (s: string) => s.replace(/[\\%_]/g, '\\$&');

const SELECT = `
  SELECT e.id, e.service_name AS service, f.language, e.file_path AS path, e.entity_name AS name, e.entity_type AS type,
         e.signature, e.description, e.generated_description AS "generatedDescription", e.priority_score,
         (SELECT count(*)::int FROM codebase_edges ed WHERE ed.service_name = e.service_name AND ed.to_file = e.file_path) AS "usedBy"`;

const FROM = `FROM codebase_exports e JOIN codebase_files f ON f.service_name = e.service_name AND f.file_path = e.file_path`;

const NORMALIZED_NAME = `replace(lower(entity_name), '_', '')`;

/**
 * Builds the relevance score. Per token: 6 for an exact name, 4 for a name prefix, 3 for a name
 * substring, +1 each for description and signature (so 3 still means "a word is in the name").
 * A whole identifier from the query equal to the name scores 12, a prefix of it 6. When a query has
 * several tokens and every one matches somewhere, +3 rewards covering the whole question. With
 * `search.fuzzy.enabled`, a long token that is only close to a name (a typo) scores 2.
 */
function buildRelevanceClause(tokens: string[], ids: string[], params: (string | number)[], fuzzyTokens: ReadonlySet<string> = new Set()): string {
  const push = (v: string) => `$${params.push(v)}`;
  const perToken = tokens.map((t) => {
    const sub = push(`%${escapeLikePattern(t)}%`);
    const prefix = push(`${escapeLikePattern(t)}%`);
    const exact = push(t);
    // A typo-tolerant name match (pg_trgm word similarity at or above the session threshold) scores 2, below a real substring.
    const fuzzy = fuzzyTokens.has(t) ? ` + CASE WHEN entity_name NOT ILIKE ${sub} AND ${push(t)} <% entity_name THEN 2 ELSE 0 END` : '';
    return {
      score: `(CASE WHEN lower(entity_name) = ${exact} THEN 6 WHEN entity_name ILIKE ${prefix} THEN 4 WHEN entity_name ILIKE ${sub} THEN 3 ELSE 0 END${fuzzy}
             + CASE WHEN coalesce(description, generated_description) ILIKE ${sub} THEN 1 ELSE 0 END
             + CASE WHEN signature ILIKE ${sub} THEN 1 ELSE 0 END)`,
      hit: `(entity_name ILIKE ${sub} OR coalesce(description, generated_description) ILIKE ${sub} OR signature ILIKE ${sub})::int`,
    };
  });
  const idScores = ids.map((id) => {
    const exact = push(id);
    const prefix = push(`${escapeLikePattern(id)}%`);
    return `(CASE WHEN ${NORMALIZED_NAME} = ${exact} THEN 12 WHEN ${NORMALIZED_NAME} LIKE ${prefix} THEN 6 ELSE 0 END)`;
  });
  const parts = [...perToken.map((p) => p.score), ...idScores];
  if (tokens.length > 1) {
    parts.push(`(CASE WHEN ${perToken.map((p) => p.hit).join(' + ')} = ${tokens.length} THEN 3 ELSE 0 END)`);
  }
  return parts.join(' + ');
}

/**
 * Candidate filters served by the GIN indexes. `ts`: a token is a word prefix in the full-text vector
 * (name, description, signature). `name`: a token is a substring of the entity name (trigram index).
 * Tokens are `[a-z0-9]+`, so the tsquery is safe. `match` is their union.
 */
function buildCandidateFilter(tokens: string[], params: (string | number)[]): { ts: string; name: string; match: string; query: string } {
  const tsq = `$${params.push(tokens.map((t) => `${t}:*`).join(' | '))}`;
  const query = `to_tsquery('simple', ${tsq})`;
  const ts = `e.search_tsv @@ ${query}`;
  const name = tokens.map((t) => `e.entity_name ILIKE $${params.push(`%${escapeLikePattern(t)}%`)}`).join(' OR ');
  return { ts, name, match: `(${ts} OR ${name})`, query };
}

interface RankedQuery {
  /** SQL expression (over `e`) for the relevance score. */
  relevance: string;
  /** SQL expression for the full-text rank tiebreaker. */
  textRank: string;
  /** WHERE clause over `e`, including the keyword `WHERE`. */
  where: string;
  /** Predicate on `relevance` applied before ranking, e.g. `relevance >= $5`; empty for none. */
  minRelevance: string;
  /** Placeholder for the row limit, e.g. `$6`. */
  limit: string;
  /** Optional CTE (`name AS (...)`) the `where` clause may refer to. */
  cte?: string;
  /**
   * Keep each service's best `min` rows with relevance >= `minRelevance` ahead of the global order,
   * so a large service cannot crowd a small one out of the limit. Needs `service_name` in the inner select.
   */
  perService?: { min: number; minRelevance: number };
  /** Keep only the best ranked row of each (name, signature) before the limit, so copies of one export do not use up the result slots. */
  dedupe?: boolean;
}

/**
 * Ranks in a narrow query (id and sort keys only), keeps the top N, then joins back for the wide
 * columns. Sorting full rows (signature, description) for every candidate spills to disk on large
 * indexes; and the `usedBy` subquery only runs for the rows that survive the limit.
 */
function rankedSql({ relevance, textRank, where, minRelevance, limit, cte, perService, dedupe }: RankedQuery): string {
  const order = 'relevance * 10 + priority_score DESC, text_rank DESC, entity_name';
  // Both numbers come from the zod-validated config (integers), so they are safe to inline.
  const guaranteed = perService && perService.min > 0
    ? `(svc_rank <= ${Math.trunc(perService.min)} AND relevance >= ${Math.trunc(perService.minRelevance)}) DESC, `
    : '';
  const narrow = `SELECT e.id, e.service_name, e.priority_score, e.entity_name, ${relevance} AS relevance, ${textRank} AS text_rank${dedupe ? ', md5(e.signature) AS sig' : ''}
                        FROM codebase_exports e ${where}`;
  const source = dedupe
    ? `SELECT d.* FROM (SELECT n.*, row_number() OVER (PARTITION BY entity_name, sig ORDER BY ${order}) AS dup_rank FROM (${narrow}) n) d WHERE dup_rank = 1`
    : narrow;
  return `WITH ${cte ? `${cte},` : ''} top AS (
      SELECT id, relevance, priority_score, entity_name, text_rank
        FROM (SELECT r.*, row_number() OVER (PARTITION BY service_name ORDER BY ${order}) AS svc_rank
                FROM (${source}) r
               ${minRelevance ? `WHERE ${minRelevance}` : ''}) q
       ORDER BY ${guaranteed}${order}
       LIMIT ${limit})
    SELECT * FROM (${SELECT}, t.relevance, t.text_rank ${FROM} JOIN top t ON t.id = e.id) s
     ORDER BY relevance * 10 + priority_score DESC, text_rank DESC, name`;
}

/** A copy of an export: same name and signature, other location. */
export interface ExportCopy {
  name: string;
  signature: string;
  service: string;
  path: string;
}

/** Sets `alsoIn` on each row to the `service:path` of its copies (same name and signature) other than itself. Pure; rows are not mutated. */
export function withCopies(rows: Contract[], copies: ExportCopy[]): Contract[] {
  const byKey = new Map<string, string[]>();
  for (const c of copies) {
    const key = `${c.name}\u0000${c.signature}`;
    (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(`${c.service}:${c.path}`);
  }
  return rows.map((row) => {
    const own = `${row.service}:${row.path}`;
    const others = (byKey.get(`${row.name}\u0000${row.signature}`) ?? []).filter((loc) => loc !== own).sort();
    return others.length ? { ...row, alsoIn: others } : row;
  });
}

/** Looks up the copies of the exports in `rows` (same name and signature, any location, within `service` when given). */
async function attachCopies(pool: pg.Pool, rows: Contract[], service?: string): Promise<Contract[]> {
  if (!rows.length) return rows;
  const { rows: copies } = await pool.query(
    `SELECT entity_name AS name, signature, service_name AS service, file_path AS path
       FROM codebase_exports
      WHERE entity_name = ANY($1::text[]) AND ($2::text IS NULL OR service_name = $2)`,
    [[...new Set(rows.map((r) => r.name))], service ?? null],
  );
  return withCopies(rows, copies);
}

/**
 * Tier 1: keyword match (identifier-aware) over names, descriptions and signatures, boosted by priority_score.
 * Copies of one export (the same code indexed under several services) come back once, with the other
 * locations in `alsoIn`; a different signature under the same name is a different contract and stays.
 */
export async function searchExports(pool: pg.Pool, query: string, limit: number, service?: string, minRelevance = 1, queryVector?: string): Promise<Contract[]> {
  let rows: Contract[];
  if (!queryVector) rows = await searchExportsBy(pool, query, limit, service, minRelevance);
  else {
    try {
      rows = await searchExportsBy(pool, query, limit, service, minRelevance, queryVector);
    } catch (err) {
      // pgvector or the embedding column is missing (extension not installed, index not built yet): keywords still work.
      logError('semantic search failed, using keywords only', err);
      rows = await searchExportsBy(pool, query, limit, service, minRelevance);
    }
  }
  return attachCopies(pool, rows, service);
}

async function searchExportsBy(pool: pg.Pool, query: string, limit: number, service: string | undefined, minRelevance: number, queryVector?: string): Promise<Contract[]> {
  const tokens = tokenize(query);
  if (!tokens.length) return [];
  const params: (string | number)[] = [];
  const { fuzzy } = config.search;
  const fuzzyTokens = new Set(fuzzy.enabled ? tokens.filter((t) => t.length >= fuzzy.minTokenLength) : []);
  const relevanceClause = buildRelevanceClause(tokens, identifiers(query), params, fuzzyTokens);

  const candidates = buildCandidateFilter(tokens, params);
  let scope = '';
  if (service) {
    params.push(service);
    scope = ` AND e.service_name = $${params.length}`;
  }
  params.push(config.search.candidateLimit);
  const cap = `$${params.length}`;
  // Score only the best rows of each source: top full-text rank, and highest-priority name matches.
  // Semantic matches (nearest vectors above the similarity floor) join the candidates and count as a name-level match (3).
  let semCte = '';
  let semCandidates = '';
  let semRelevance = '';
  let semRank = '';
  if (queryVector) {
    const vec = `$${params.push(queryVector)}::vector`;
    const floor = `$${params.push(config.embeddings.minSimilarity)}::float8`;
    const near = `$${params.push(config.embeddings.candidateLimit)}`;
    // rnk 1 is the nearest row; the closest `topCount` get `topRelevance`, the others the name-level 3.
    semCte = `sem AS (SELECT id, sim, row_number() OVER (ORDER BY sim DESC) AS rnk
                       FROM (SELECT e.id, 1 - (e.embedding <=> ${vec}) AS sim FROM codebase_exports e
                       WHERE e.embedding IS NOT NULL${scope} ORDER BY e.embedding <=> ${vec} LIMIT ${near}) n WHERE sim >= ${floor}),
      `;
    semCandidates = '\n      UNION\n      (SELECT id FROM sem)';
    semRelevance = ` + COALESCE((SELECT CASE WHEN rnk <= ${Math.trunc(config.embeddings.topCount)} THEN ${Math.trunc(config.embeddings.topRelevance)} ELSE 3 END FROM sem WHERE sem.id = e.id), 0)`;
    semRank = ' + COALESCE((SELECT sim FROM sem WHERE sem.id = e.id), 0)';
  }
  // Names close to a token (`token <% name` uses the trigram index at pg_trgm.word_similarity_threshold).
  const fuzzyCandidates = fuzzyTokens.size
    ? `\n      UNION\n      (SELECT e.id FROM codebase_exports e WHERE (${[...fuzzyTokens].map((t) => `$${params.push(t)} <% e.entity_name`).join(' OR ')})${scope}
        ORDER BY e.priority_score DESC LIMIT ${cap})`
    : '';
  const cte = `${semCte}cand AS (
      (SELECT e.id FROM codebase_exports e WHERE ${candidates.ts}${scope}
        ORDER BY ts_rank_cd(e.search_tsv, ${candidates.query}, 32) DESC, e.priority_score DESC LIMIT ${cap})
      UNION
      (SELECT e.id FROM codebase_exports e WHERE (${candidates.name})${scope}
        ORDER BY e.priority_score DESC LIMIT ${cap})${fuzzyCandidates}${semCandidates})`;
  params.push(minRelevance, limit);
  const { rows } = await pool.query(
    rankedSql({
      cte,
      relevance: relevanceClause + semRelevance,
      textRank: `ts_rank_cd(e.search_tsv, ${candidates.query}, 32)${semRank}`,
      where: 'WHERE e.id IN (SELECT id FROM cand)',
      minRelevance: `relevance >= $${params.length - 1}`,
      limit: `$${params.length}`,
      perService: service ? undefined : { min: config.search.perServiceMin, minRelevance: config.search.perServiceMinRelevance },
      dedupe: true,
    }),
    params,
  );
  return rows;
}

/** Top contracts by priority, streamed. */
export function streamTopExports(pool: pg.Pool, limit: number): AsyncGenerator<Contract> {
  return streamRows<Contract>(pool, `${SELECT} ${FROM} ORDER BY e.priority_score DESC, e.entity_name LIMIT $1`, [limit]);
}

/** Find exports by exact name match, streamed. */
export function streamSymbols(pool: pg.Pool, name: string, limit: number, service?: string): AsyncGenerator<Contract> {
  const params: (string | number)[] = [name];
  let where = 'WHERE e.entity_name = $1';
  if (service) {
    params.push(service);
    where += ` AND e.service_name = $${params.length}`;
  }
  params.push(limit);
  return streamRows<Contract>(
    pool,
    `${SELECT} ${FROM} ${where} ORDER BY e.priority_score DESC, e.entity_name LIMIT $${params.length}`,
    params,
  );
}

/** All exports of one file, streamed. */
export function streamFileExports(pool: pg.Pool, service: string, path: string, limit: number): AsyncGenerator<Contract> {
  return streamRows<Contract>(
    pool,
    `${SELECT} ${FROM} WHERE e.service_name = $1 AND e.file_path = $2 ORDER BY e.entity_name LIMIT $3`,
    [service, path, limit],
  );
}

/**
 * Exports whose name equals `name` ignoring case, or starts with it (`useauth` finds `useAuth` and
 * `useAuthState`). Exact-ignoring-case matches come first. Used when the exact lookup finds nothing.
 */
export function streamSymbolsLoose(pool: pg.Pool, name: string, limit: number, service?: string): AsyncGenerator<Contract> {
  const params: (string | number)[] = [name.toLowerCase(), `${escapeLikePattern(name.toLowerCase())}%`];
  let where = 'WHERE (lower(e.entity_name) = $1 OR lower(e.entity_name) LIKE $2)';
  if (service) {
    params.push(service);
    where += ` AND e.service_name = $${params.length}`;
  }
  params.push(limit);
  return streamRows<Contract>(
    pool,
    `${SELECT} ${FROM} ${where} ORDER BY (lower(e.entity_name) = $1) DESC, e.priority_score DESC, e.entity_name LIMIT $${params.length}`,
    params,
  );
}

/**
 * Files that import a file. The graph links files, not individual exports, so this cannot say
 * which export an importer uses.
 */
export async function getImporters(pool: pg.Pool, service: string, path: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT from_file
     FROM codebase_edges
     WHERE service_name = $1 AND to_file = $2
     ORDER BY from_file`,
    [service, path],
  );
  return rows.map((r) => r.from_file as string);
}

/**
 * Up to `perFile` importing files for each of the given files, in one query (alphabetical per file).
 * Keys are `service\u0000path`; files nobody imports are absent.
 */
export async function getTopImporters(pool: pg.Pool, files: { service: string; path: string }[], perFile: number): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!files.length) return out;
  const { rows } = await pool.query(
    `SELECT service_name, to_file, from_file FROM (
       SELECT service_name, to_file, from_file,
              row_number() OVER (PARTITION BY service_name, to_file ORDER BY from_file) AS rn
         FROM (SELECT DISTINCT service_name, to_file, from_file FROM codebase_edges
                WHERE (service_name, to_file) IN (SELECT * FROM unnest($1::text[], $2::text[]))) d
     ) t WHERE rn <= $3`,
    [files.map((f) => f.service), files.map((f) => f.path), perFile],
  );
  for (const r of rows) {
    const key = `${r.service_name}\u0000${r.to_file}`;
    const list = out.get(key) ?? [];
    list.push(r.from_file as string);
    out.set(key, list);
  }
  return out;
}

/** Names of every indexed service, alphabetical. */
export async function listServices(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query('SELECT DISTINCT service_name FROM codebase_files ORDER BY service_name');
  return rows.map((r) => r.service_name as string);
}

export interface ServiceSummary {
  service: string;
  files: number;
  exports: number;
}

/** Every indexed service with its file and export counts, alphabetical. */
export async function listServiceSummaries(pool: pg.Pool): Promise<ServiceSummary[]> {
  const { rows } = await pool.query(
    `SELECT f.service_name AS service, count(*)::int AS files, coalesce(sum(x.n), 0)::int AS exports
       FROM codebase_files f
       LEFT JOIN LATERAL (SELECT count(*) AS n FROM codebase_exports e WHERE e.service_name = f.service_name AND e.file_path = f.file_path) x ON true
      GROUP BY f.service_name
      ORDER BY f.service_name`,
  );
  return rows;
}

export interface IndexedFile {
  service: string;
  path: string;
  language: string;
  exports: number;
}

const FILE_SELECT = `
  SELECT f.service_name AS service, f.file_path AS path, f.language,
         (SELECT count(*)::int FROM codebase_exports e WHERE e.service_name = f.service_name AND e.file_path = f.file_path) AS exports
    FROM codebase_files f`;

/** Indexed files of one service whose path starts with `prefix` (all files when empty), alphabetical. */
export async function listFiles(pool: pg.Pool, service: string, prefix: string, limit: number): Promise<IndexedFile[]> {
  const { rows } = await pool.query(
    `${FILE_SELECT} WHERE f.service_name = $1 AND f.file_path LIKE $2 ORDER BY f.file_path LIMIT $3`,
    [service, `${escapeLikePattern(prefix)}%`, limit],
  );
  return rows;
}

/** Indexed files whose path contains `query` (case-insensitive) and starts with `prefix`, shortest path first. */
export async function findFiles(pool: pg.Pool, query: string, limit: number, service?: string, prefix?: string): Promise<IndexedFile[]> {
  const params: (string | number)[] = [`%${escapeLikePattern(query)}%`];
  let where = 'WHERE f.file_path ILIKE $1';
  if (service) {
    params.push(service);
    where += ` AND f.service_name = $${params.length}`;
  }
  if (prefix) {
    params.push(`${escapeLikePattern(prefix)}%`);
    where += ` AND f.file_path LIKE $${params.length}`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `${FILE_SELECT} ${where} ORDER BY length(f.file_path), f.service_name, f.file_path LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/** Files that one file imports (the reverse of getImporters), within the same service. */
export async function getDependencies(pool: pg.Pool, service: string, path: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT to_file
     FROM codebase_edges
     WHERE service_name = $1 AND from_file = $2
     ORDER BY to_file`,
    [service, path],
  );
  return rows.map((r) => r.to_file as string);
}

/** All exports of one service ranked by priority, streamed. */
export function streamServiceExports(pool: pg.Pool, service: string, limit: number): AsyncGenerator<Contract> {
  return streamRows<Contract>(
    pool,
    `${SELECT} ${FROM} WHERE e.service_name = $1 ORDER BY e.priority_score DESC, e.entity_name LIMIT $2`,
    [service, limit],
  );
}

/** Search exports by entity type with an optional keyword filter, best first. */
export async function searchByType(pool: pg.Pool, type: string, query?: string, service?: string, limit = 50): Promise<Contract[]> {
  const params: (string | number)[] = [type];
  let where = 'WHERE e.entity_type = $1';
  if (service) {
    params.push(service);
    where += ` AND e.service_name = $${params.length}`;
  }
  const tokens = query ? tokenize(query) : [];
  const relevance = tokens.length ? buildRelevanceClause(tokens, identifiers(query!), params) : '0';
  params.push(limit);
  const { rows } = await pool.query(
    rankedSql({ relevance, textRank: '0', where, minRelevance: tokens.length ? 'relevance > 0' : '', limit: `$${params.length}` }),
    params,
  );
  return rows;
}

/** All exports in a stable order, for paging with offset/limit. */
export function streamAllExports(pool: pg.Pool, offset: number, limit: number): AsyncGenerator<Contract> {
  return streamRows<Contract>(
    pool,
    `${SELECT} ${FROM} ORDER BY e.service_name, e.file_path, e.entity_name OFFSET $1 LIMIT $2`,
    [offset, limit],
  );
}

export interface DependencyEdge {
  service: string;
  from: string;
  to: string;
}

/** File-to-file import edges, optionally for one service, streamed. */
export function streamEdges(pool: pg.Pool, limit: number, service?: string): AsyncGenerator<DependencyEdge> {
  const params: (string | number)[] = [];
  let where = '';
  if (service) {
    params.push(service);
    where = 'WHERE service_name = $1';
  }
  params.push(limit);
  return streamRows<DependencyEdge>(
    pool,
    `SELECT service_name AS service, from_file AS "from", to_file AS "to"
       FROM codebase_edges ${where}
      ORDER BY service_name, from_file, to_file LIMIT $${params.length}`,
    params,
  );
}

export interface FieldUsageRow {
  field: string;
  reads: number;
  files: number;
}

/** Fields read off the value of one export, most-read first. Files that never destructure or index the result are not counted. */
export async function getFieldUsage(pool: pg.Pool, service: string, path: string, entity: string, limit = 50): Promise<FieldUsageRow[]> {
  const { rows } = await pool.query(
    `SELECT field_name, sum(usage_count)::int AS reads, count(*)::int AS files
     FROM codebase_field_usage
     WHERE service_name = $1 AND file_path = $2
       AND entity_name = CASE WHEN EXISTS (SELECT 1 FROM codebase_exports e WHERE e.service_name = $1 AND e.file_path = $2 AND e.entity_name = $3 AND e.is_default)
                              THEN 'default' ELSE $3 END
     GROUP BY field_name
     ORDER BY reads DESC, field_name
     LIMIT $4`,
    [service, path, entity, limit],
  );
  return rows.map((r) => ({ field: r.field_name as string, reads: r.reads as number, files: r.files as number }));
}

export interface FieldOwnerRow {
  service: string;
  path: string;
  entity: string;
  reads: number;
  files: number;
}

/** Exports whose callers read a field called `field`, most-read first. Answers "where is this property used" when the name is not an export. */
export async function findFieldOwners(pool: pg.Pool, field: string, service?: string, limit = 50): Promise<FieldOwnerRow[]> {
  const { rows } = await pool.query(
    `SELECT service_name, file_path, entity_name, sum(usage_count)::int AS reads, count(*)::int AS files
     FROM codebase_field_usage
     WHERE field_name = $1 AND ($2::text IS NULL OR service_name = $2)
     GROUP BY service_name, file_path, entity_name
     ORDER BY reads DESC, service_name, file_path, entity_name
     LIMIT $3`,
    [field, service ?? null, limit],
  );
  return rows.map((r) => ({
    service: r.service_name as string,
    path: r.file_path as string,
    entity: r.entity_name as string,
    reads: r.reads as number,
    files: r.files as number,
  }));
}

/** Files that read `field` off one export, most-read first. */
export async function getFieldReaders(pool: pg.Pool, service: string, path: string, entity: string, field: string, limit = 50): Promise<{ path: string; reads: number }[]> {
  const { rows } = await pool.query(
    `SELECT importer_path, usage_count AS reads
     FROM codebase_field_usage
     WHERE service_name = $1 AND file_path = $2 AND field_name = $4
       AND entity_name = CASE WHEN EXISTS (SELECT 1 FROM codebase_exports e WHERE e.service_name = $1 AND e.file_path = $2 AND e.entity_name = $3 AND e.is_default)
                              THEN 'default' ELSE $3 END
     ORDER BY usage_count DESC, importer_path
     LIMIT $5`,
    [service, path, entity, field, limit],
  );
  return rows.map((r) => ({ path: r.importer_path as string, reads: r.reads as number }));
}

export interface DeadCodeRow {
  service: string;
  path: string;
  name: string;
  type: string;
  usedBy: number;
  signature: string;
  description: string | null;
}

/**
 * Find potentially dead code: exports with zero or low usage across the codebase.
 * Returns exports sorted by usage count (ascending), so least-used items appear first.
 */
export async function findDeadCode(pool: pg.Pool, service?: string, maxUsage = 0, limit = 100): Promise<DeadCodeRow[]> {
  const params: (string | number)[] = [maxUsage];
  let where = 'WHERE (SELECT count(*)::int FROM codebase_edges ed WHERE ed.service_name = e.service_name AND ed.to_file = e.file_path) <= $1';
  
  if (service) {
    params.push(service);
    where += ` AND e.service_name = $${params.length}`;
  }
  
  params.push(limit);
  
  const { rows } = await pool.query(
    `${SELECT} ${FROM} ${where}
     ORDER BY "usedBy" ASC, e.service_name, e.file_path, e.entity_name
     LIMIT $${params.length}`,
    params,
  );
  
  return rows.map((r) => ({
    service: r.service as string,
    path: r.path as string,
    name: r.name as string,
    type: r.type as string,
    usedBy: r.usedBy as number,
    signature: r.signature as string,
    description: r.description as string | null,
  }));
}
