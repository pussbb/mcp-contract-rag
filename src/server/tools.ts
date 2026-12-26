import type { McpServer } from '@modelcontextprotocol/server';
import type pg from 'pg';
import { z } from 'zod';
import { config } from '../config.js';
import { searchExports, streamSymbols, streamSymbolsLoose, streamFileExports, getImporters, getTopImporters, getFieldUsage, findFieldOwners, getFieldReaders, listServices, listServiceSummaries, listFiles, findFiles, getDependencies, searchByType, findDeadCode, searchTranslations, searchGraphql, searchEndpoints, type Contract } from '../db/index.js';
import { embedQuery } from '../embeddings/index.js';
import { triage } from '../triage/lmstudio.js';
import { toManifest } from './resources.js';
import { searchDocuments } from './doc-search.js';
import { capped, reply } from './format.js';
import { text } from './input.js';

const SERVICE_HINT = 'the indexed service name as configured in contract-rag.yaml (e.g. "frontend"), not the repo folder name';
const PATH_HINT = 'path relative to the service root, without a src/ prefix (a leading "src/" or "./" is stripped if the exact path is not indexed)';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Every tool only reads the local index: lets clients skip approval prompts and retries. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Claude Code defers MCP tools behind a tool search; the two most used ones are loaded up front instead. */
const ALWAYS_LOAD = { 'anthropic/alwaysLoad': true };

/** Importers shown inline on each find_symbol result; get_imports lists them all. */
const INLINE_IMPORTERS = 5;

/** Returns an error result listing the valid names when `service` is not indexed, so a typo is not mistaken for "no results". */
async function unknownServiceError(pool: pg.Pool, service: string | undefined): Promise<ToolResult | null> {
  if (!service) return null;
  const known = await listServices(pool);
  if (known.includes(service)) return null;
  const text = `Unknown service "${service}". Indexed services: ${known.length ? known.join(', ') : '(none)'}.`;
  return { content: [{ type: 'text', text }], isError: true };
}


/** Path spellings an agent may use for the same indexed file: as given, then without `./`, a leading `/` or `src/`. */
function pathCandidates(path: string): string[] {
  const trimmed = path.trim().replace(/^(\.\/|\/)+/, '');
  return [...new Set([path, trimmed, trimmed.replace(/^src\//, '')])];
}

/**
 * Runs `lookup` with the path as given, then with common alternative spellings, and returns the first non-empty
 * result with the path that matched. When nothing matches, `hint` points at find_file instead of an empty list.
 */
async function lookupByPath<T>(
  pool: pg.Pool,
  service: string,
  path: string,
  lookup: (path: string) => Promise<T[]>,
): Promise<{ path: string; rows: T[]; hint?: string }> {
  for (const candidate of pathCandidates(path)) {
    const rows = await lookup(candidate);
    if (rows.length) return { path: candidate, rows };
  }
  const name = path.split('/').pop() ?? path;
  const similar = name.length >= 2 ? (await findFiles(pool, name, 5, service)).map((f) => f.path) : [];
  const hint = similar.length
    ? `No indexed file at "${path}" in service "${service}". Paths are relative to the service root. Similar indexed files: ${similar.join(', ')}.`
    : `No indexed file at "${path}" in service "${service}". Paths are relative to the service root; use find_file to look it up.`;
  return { path, rows: [], hint };
}

export function registerTools(server: McpServer, pool: pg.Pool): void {
  server.registerTool(
    'match_internal_utilities',
    {
      title: 'Find reusable code by need',
      _meta: ALWAYS_LOAD,
      annotations: READ_ONLY,
      description:
        'Use FIRST, before writing new code or grepping for a helper: find existing functions, hooks, components and types by what they do (plain words, e.g. "currency conversion"). Searches names, JSDoc descriptions and signatures; returns signatures only. With `type` it filters by entity kind instead (query then optional).',
      inputSchema: z.object({
        query: text().min(2).optional().describe('What you need, e.g. "currency conversion". Required unless `type` is set'),
        type: text().optional().describe('Only this kind: function, component, hook, interface, type, enum, class, abstract_class, const'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ query, type, service }) => {
      if (!query && !type) return { content: [{ type: 'text', text: 'Pass `query`, `type`, or both.' }], isError: true };
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      if (type) {
        const contracts = await searchByType(pool, type, query, service);
        return reply(capped(contracts.map(toManifest), 50));
      }
      const candidates = await searchExports(pool, query!, config.search.tier1Limit, service, 1, await embedQuery(query!));
      const { mode, contracts } = await triage(query!, candidates);
      const hint = contracts.length ? undefined : 'No match. Try find_file for a file name, find_symbol for an exact name, or grep for non-indexed files.';
      return reply({ query, triage: mode, contracts: contracts.map(toManifest), hint });
    },
  );

  server.registerTool(
    'find_symbol',
    {
      title: 'Find a symbol by name',
      _meta: ALWAYS_LOAD,
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grep/rg to find where a function, component or type is defined and who imports it. Exact name in, signature, file, `usedBy` (importer-file count) and the first few `importers`. If the name is a property callers read off an export (e.g. a hook\'s return field), `fieldOwners` lists the exports exposing it.',
      inputSchema: z.object({
        name: text().describe('Exact symbol name to find'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ name, service }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const contracts: Contract[] = [];
      for await (const c of streamSymbols(pool, name, config.search.maxRows, service)) contracts.push(c);
      if (contracts.length) {
        const files = [...new Map(contracts.map((c) => [`${c.service}\u0000${c.path}`, { service: c.service, path: c.path }])).values()];
        const importers = await getTopImporters(pool, files, INLINE_IMPORTERS);
        const rows = contracts.map((c) => ({ ...toManifest(c), importers: importers.get(`${c.service}\u0000${c.path}`) ?? [] }));
        return reply(capped(rows, config.search.maxRows));
      }
      // Not an export: it may be a property that callers read off an export (e.g. `isAdmin` from `useAuth()`).
      const fieldOwners = await findFieldOwners(pool, name, service, config.search.maxRows);
      if (!fieldOwners.length) {
        // Last resort: the name may differ only in case, or be the start of a longer name.
        const loose: Contract[] = [];
        for await (const c of streamSymbolsLoose(pool, name, 20, service)) loose.push(c);
        if (!loose.length) return reply([]);
        const rows = loose.map((c) => toManifest(c));
        return reply({ symbols: rows, hint: `No export is named exactly "${name}"; these match ignoring case or as a name prefix.` });
      }
      const hint = 'No export has this name, but callers read it as a field of these exports. Call get_field_usage with {service, path, entity, field} to list the files that read it.';
      return reply({ symbols: [], fieldOwners, hint });
    },
  );

  server.registerTool(
    'list_file_exports',
    {
      title: 'List exports of a file',
      annotations: READ_ONLY,
      description: 'Use INSTEAD of opening a file just to see its API: lists every exported contract (name, kind, signature, JSDoc description) of one file. Needs both `service` and `path`.',
      inputSchema: z.object({
        service: text().describe(`Required. Indexed service: ${SERVICE_HINT}`),
        path: text().describe(`File ${PATH_HINT}`),
      }),
    },
    async ({ service, path }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const found = await lookupByPath(pool, service, path, async (candidate) => {
        const rows: Contract[] = [];
        for await (const c of streamFileExports(pool, service, candidate, config.search.maxRows)) rows.push(c);
        return rows;
      });
      if (found.hint) return reply({ contracts: [], hint: found.hint });
      return reply(capped(found.rows.map(toManifest), config.search.maxRows));
    },
  );

  server.registerTool(
    'get_imports',
    {
      title: 'File import graph',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grepping for import statements: the file-level import graph of one file. `importers` (default) = files that import it, i.e. who depends on it; `dependencies` = files it imports. Does not narrow to a single export; for which fields callers read use get_field_usage. The index can trail the repo until the next sync.',
      inputSchema: z.object({
        service: text().describe(`Required. Indexed service: ${SERVICE_HINT}`),
        path: text().describe(`File ${PATH_HINT}; take it from find_symbol, find_file or list_file_exports`),
        direction: z.enum(['importers', 'dependencies']).default('importers').describe('importers: who imports this file. dependencies: what this file imports'),
      }),
    },
    async ({ service, path, direction = 'importers' }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const lookup = (p: string) => (direction === 'importers' ? getImporters(pool, service, p) : getDependencies(pool, service, p));
      const found = await lookupByPath(pool, service, path, lookup);
      // An indexed file nobody imports has no rows either: keep the hint only when the file itself is unknown.
      const known = found.hint ? (await findFiles(pool, path, 20, service)).some((f) => pathCandidates(path).includes(f.path)) : true;
      return reply({ service, path: found.path, direction, files: found.rows, hint: known ? undefined : found.hint });
    },
  );

  server.registerTool(
    'list_services',
    {
      title: 'List indexed services',
      annotations: READ_ONLY,
      description: 'List the indexed services with file and export counts, to learn the valid `service` names.',
      inputSchema: z.object({}),
    },
    async () => reply(await listServiceSummaries(pool)),
  );

  server.registerTool(
    'find_file',
    {
      title: 'Find or browse files',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of Glob/find/ls to locate an indexed file or list a folder. `query`: case-insensitive part of a file name or path (e.g. "useAuth"). `prefix`: list a folder (e.g. "hooks/"; needs `service`). Returns service, path and export count. Only indexed files appear.',
      inputSchema: z.object({
        query: text().min(2).optional().describe('Part of the file name or path'),
        prefix: text().optional().describe(`Only files whose ${PATH_HINT} starts with this, e.g. "hooks/". With no query, lists the folder`),
        service: text().optional().describe(`Limit to one indexed service (required without \`query\`): ${SERVICE_HINT}`),
      }),
    },
    async ({ query, prefix, service }) => {
      if (!query && !service) return { content: [{ type: 'text', text: 'Pass `query`, or `service` (with an optional `prefix`) to browse.' }], isError: true };
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const files = query
        ? await findFiles(pool, query, config.search.maxRows, service, prefix)
        : await listFiles(pool, service!, prefix ?? '', config.search.maxRows);
      return reply(capped(files, config.search.maxRows));
    },
  );

  server.registerTool(
    'get_field_usage',
    {
      title: 'Field usage of an export',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grepping for a property name: ranks the fields that callers read off one export, e.g. which of `user` / `isViewer` are destructured from `useAuth()`. Counts `const { a } = fn()`, `const x = fn(); x.a` and the same on imported values, per read; objects passed on whole are not counted. `path` must be the file that defines the export (barrel re-exports are not followed): get it from find_symbol.',
      inputSchema: z.object({
        service: text().describe(`Required. Indexed service: ${SERVICE_HINT}`),
        path: text().describe(`File that exports the entity, ${PATH_HINT}`),
        entity: text().describe('Exported name, e.g. "useAuth"'),
        field: text().optional().describe('Optional field name; when set, lists the files that read that field instead of ranking all fields'),
      }),
    },
    async ({ service, path, entity, field }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      if (field) return reply({ service, path, entity, field, readers: await getFieldReaders(pool, service, path, entity, field, config.search.maxRows) });
      return reply({ service, path, entity, fields: await getFieldUsage(pool, service, path, entity, config.search.maxRows) });
    },
  );

  server.registerTool(
    'find_dead_code',
    {
      title: 'Find unused exports',
      annotations: READ_ONLY,
      description: 'Exports with zero or low usage, least used first. Usage is file-level (importer files), so an export in an imported file can look used even if nobody calls it.',
      inputSchema: z.object({
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
        maxUsage: z.number().default(0).describe('Maximum usage count to include (0 = unused; 1-3 for low usage)'),
        limit: z.number().default(30).describe('Maximum number of results to return'),
      }),
    },
    async ({ service, maxUsage = 0, limit = 30 }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      return reply(capped(await findDeadCode(pool, service, maxUsage, limit), limit));
    },
  );

  server.registerTool(
    'search_documents',
    {
      title: 'Search documentation',
      annotations: READ_ONLY,
      description:
        'Use FIRST, instead of grep/ls/cat over docs/ or *.md files, for "what do the docs say about X" and "which documents mention X". Searches all indexed documentation (Markdown, reStructuredText, txt), including doc folders outside the code root, ranks by relevance and handles word forms (deploy/deployment). Words need not sit on one line. Returns the best few documents with the matching passage and their path (relative to the service root, e.g. `../docs/architecture.md`); Read that path only if the snippet is not enough. Grep only for an exact string or a line number.',
      inputSchema: z.object({
        query: text().min(2).describe('Search query for documentation'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ query, service }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      return reply(await searchDocuments(query, pool, service));
    },
  );

  server.registerTool(
    'find_text',
    {
      title: 'Find a translation or UI text',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grepping locale/i18n JSON files or the source for a translation key or a visible text. `query` is a key (`impersonation.banner`, or part of one) or a piece of the text a user sees ("Back to my account"), case-insensitive. Returns each matching key with its text in every language, `missingIn` (languages without it), the locale `files` that define it, and `usedIn` (source file + line of `t(\'key\')` / `i18nKey` calls; `dynamic` = a template-literal prefix). `unresolved` lists keys used in code that no locale file defines.',
      inputSchema: z.object({
        query: text().min(2).describe('Translation key (or part of it) or visible text, e.g. "impersonation.banner" or "Back to my account"'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ query, service }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const { hits, unresolved } = await searchTranslations(pool, query, 20, service);
      const hint = hits.length || unresolved.length ? undefined : 'No translation key or text matches. Locale files are found by `translations.pattern`; for other strings grep the source.';
      return reply({ query, translations: hits, unresolved, hint });
    },
  );

  server.registerTool(
    'find_graphql',
    {
      title: 'Find a GraphQL field, type or variable',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grepping .graphql schemas and gql`...` / graphql(`...`) operations for a GraphQL name: a field (`resultingMarketId`), `Type.field`, a type, an enum value or an operation variable, case-insensitive. Returns `definitions` (schema type + declared type, file, line), `implementedIn` (Pothos code-first schemas: file and line of the resolver, or of the type), `fields` when the name is a type, and `usedIn`: every operation or fragment that selects the field or declares the variable, with file, line, operation name and the field path (`proposals.items`). Generated code is not indexed.',
      inputSchema: z.object({
        name: text().min(2).describe('GraphQL name, e.g. "resultingMarketId", "Market.title", "SubmissionStatus" or "limit"'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ name, service }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const r = await searchGraphql(pool, name, 20, service);
      const hint = r.definitions.length || r.implementedIn.length || r.usedIn.length ? undefined : 'No GraphQL type, field, enum value or variable matches. Schemas are read from .graphql/.gql files, gql/graphql templates and Pothos builder calls; generated code is excluded (`graphql.exclude`).';
      return reply({ name, ...r, hint });
    },
  );

  server.registerTool(
    'find_endpoint',
    {
      title: 'Find an HTTP endpoint',
      annotations: READ_ONLY,
      description:
        'Use INSTEAD of grepping route decorators, urls.py or /openapi.json for a FastAPI, Flask or Django (REST framework) endpoint. `query` is a route or part of it (`/v3/admin/customers`, `customers/{id}`, optionally with a method: `POST /v3/admin/customers`), a handler name, text from its summary/description/tag, a parameter name (`authtoken`) or a request-model field. Returns method, full path (router, blueprint and `include()` prefixes resolved across files; parameters as `{id}`; method `ANY` when a Django view does not limit it), summary, description, tags, deprecated, handler file:line, parameters (query/path/header/body, with descriptions), `dependencies` (auth), and the request and response models with their fields. Handlers that read parameters by hand show them in `extra`.',
      inputSchema: z.object({
        query: text().min(2).describe('Route, handler name, text or parameter name, e.g. "/v3/admin/customers", "POST /v2/login", "authtoken"'),
        service: text().optional().describe(`Limit to one indexed service: ${SERVICE_HINT}`),
      }),
    },
    async ({ query, service }) => {
      const bad = await unknownServiceError(pool, service);
      if (bad) return bad;
      const { hits, total } = await searchEndpoints(pool, query, 15, service);
      const hint = hits.length ? (total > hits.length ? `${total} endpoints match; the first ${hits.length} are shown. Narrow the query with a longer route or a method.` : undefined) : 'No endpoint matches. Endpoints are read from FastAPI, Flask and Django (REST framework) source in Python files; other frameworks are not indexed.';
      return reply({ query, endpoints: hits, hint });
    },
  );
}
