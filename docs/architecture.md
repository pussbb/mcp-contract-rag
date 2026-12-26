# Architecture: Contract-Based Automated MCP RAG

> Status: **first implementation** (Node.js + TypeScript + PostgreSQL). Multi-service and Python support are described in [`polyglot-spec.md`](./polyglot-spec.md), which also lists open gaps. Where this page and that one differ on the schema, `polyglot-spec.md` and `database/schema.sql` win.

## 1. Paradigm

Classic codebase RAG injects raw source files or Markdown chunks into the context window. That is slow and exhausts token budgets.

This design is a **Contract-Based Graph RAG**. Raw source (`.ts`, `.tsx`) stays on local disk. The MCP client (Claude Code) only sees **contract manifests** (JSON): interface boundaries, parameter types and short descriptions. A local, fast LLM triage layer filters and compresses them before they reach the primary agent.

## 2. Workspace layout

Single lightweight Node.js runtime.

```
mcp-contract-rag/
├── database/schema.sql        # PostgreSQL schema
├── docs/architecture.md       # this file
├── templates/                 # project skill, example plugin
└── src/
    ├── db/                    # all SQL, nowhere else (test/sql-location.test.ts)
    ├── parser/                # crawl, mtime + MD5 skip, extractors, sync
    ├── triage/                # OpenAI-compatible / Anthropic client + fallback
    ├── llm/                   # model HTTP client, `llm()` for plugins
    ├── plugins/               # checks, databases, user plugins (plugins.md)
    ├── hooks/                 # Claude Code hooks (hooks.md)
    └── server/                # MCP tools, prompts, resources, stdio and HTTP
```

## 3. Storage (PostgreSQL)

See [`database/schema.sql`](../database/schema.sql).

| Table | Purpose |
|---|---|
| `codebase_files` | One row per source file, keyed by `(service_name, file_path)`: name, MD5 `content_hash` for incremental skips, `language`, timestamps. |
| `codebase_exports` | Exported entities: `entity_name`, `entity_type` (component, hook, function, interface), `signature`, cleaned JSDoc `description`, `priority_score` (weight by folder). Unique per `(service_name, file_path, entity_name)`. |
| `codebase_edges` | Import graph inside a service: `from_file` (consumer) to `to_file` (provider). |
| `codebase_external_deps` | Third-party packages (`npm` / `pypi`) imported per file. |
| `codebase_field_usage` | Per `(service_name, importer_path, file_path, entity_name, field_name)` a `usage_count`: how often the importer reads a field off the value of an imported export (`const { isViewer } = useAuth()`, `const a = useAuth(); a.user`). `file_path` is the file the import specifier resolves to, so a barrel re-export is not followed. Default exports are stored under `entity_name = 'default'` and matched through `codebase_exports.is_default`. Rows go with their importer on re-index (FK cascade). Feeds the `get_field_usage` tool (ranked fields, or with `field` the reader files), the `find_symbol` fallback that lists `fieldOwners` when the name is a field and not an export, and `ranking.fieldUsageWeight`. Scopes are ignored, and callers that pass the whole object on are not counted. |

Translations (`find_text`): `codebase_translation_files` and `codebase_translations` hold one row per `(service, file, key)` with `locale`, `namespace` and the text, from locale files: JSON (nested objects joined with `.`, folders matched by `translations.pattern`), gettext `.po` (key = msgid, `ctx|msgid` with a context) and .NET `.resx` (`Strings.de.resx` is locale `de`). `codebase_translation_usage` holds the source lines that ask for a key, found by regex per language (`t('a.b')`, `i18nKey` in TS/JS; `_("x")`, `gettext` in Python; `Localizer["x"]`, `GetString("x")` in C#) and written for changed files only. A template literal `t(\`status.${s}\`)` is stored by its fixed prefix with `dynamic = true` and matches every key under it. The scan reruns for all files when `translations.functions` / `indexers` / `attributes` change (signature in `codebase_meta`). Dotted keys and key lookups are regex based, not AST based: a key built by concatenation or held in a variable is not seen. `find_text` also lists keys used in code that no locale file defines (`unresolved`) and the languages missing a key (`missingIn`).

GraphQL (`find_graphql`): `codebase_graphql` holds one row per name with `kind`: `type` (object, input, enum, interface, union, scalar), `field` and `enum_value` (schema definitions, `parent` = the type, `type` = `(args): Type!`), `selection` (a field selected in an operation or fragment, `parent` = dotted path of the parent fields, `op` = operation or fragment name) and `variable` (an operation variable and its type). Sources: `.graphql` / `.gql` / `.graphqls` files (hash-tracked in `codebase_graphql_files`) and `gql` / `graphql` templates in changed TypeScript files and `gql("""...""")` in Python, parsed with the `graphql` package, with the right file line. `${fragment}` interpolations are dropped, an invalid document is skipped, generated folders are excluded (`graphql.exclude`), and rows of deleted files are pruned. Selections are not resolved against the schema, so a field name shared by several types lists all selections with their path. C# has no embedded-document scan yet. Code-first schemas (Pothos, `src/parser/pothos.ts`) add the kinds `code_type` and `resolver`, returned as `implementedIn`: calls on a `builder` (`objectRef`, `objectType`, `queryField(s)`, `mutationField(s)`, `objectField(s)`, `inputType`, `enumType`, the Prisma, Drizzle and dataloader variants, ...) and `ref.implement`, with the fields of the `fields` function and what it spreads, and names from a loop over a literal table (the line is then the table row). A field added to an imported type stores the file and constant of its ref and is joined at search time, so a renamed type needs no rescan. Not followed: field names computed at runtime, field functions imported from another file, fields added by plugins (Relay connections), and other code-first libraries (Nexus, TypeGraphQL).

HTTP API (`find_endpoint`), FastAPI: the Python extractor returns per file the `APIRouter(...)` / `FastAPI(...)` variables (prefix, tags, deprecated), `include_router(...)` calls (target, prefix, tags), route decorators (`@router.get/post/...`, `api_route`) with summary, description (or docstring), tags, `response_model`, `status_code`, handler parameters, `Depends(...)` dependencies and `openapi_extra`, models (classes with annotated fields, `Field(description=)`), and `Annotated[..., Query(...)]` parameter aliases. The facts are kept in `codebase_api_facts` (one JSONB row per file, cascade). Whenever a Python file changed or went away, `resolveEndpoints` (`src/parser/api.ts`) recomputes the endpoints of the service from all facts: the full route is the prefixes of every router above it through `include_router` (resolved over imports, also across packages) plus the router's own prefix plus the decorator path, a router included twice yields two endpoints, `dependencies=` of the app, routers and `include_router` calls above are added to the route's own, and a router nobody includes is kept with `mounted = false`. Parameters are `path` when named in the route, `query`/`header`/`body`... when declared, a documented alias's kind, `body` for a known model, else `query`. Results are in `codebase_api_endpoints` / `codebase_api_models`. Static analysis only: a prefix computed at runtime counts as empty, routes added in loops or by helpers are missed, parameters a handler reads by hand are only visible through `openapi_extra` (`extra`), and no response schemas beyond `response_model` fields. Other frameworks (NestJS, ASP.NET) are not indexed.

Flask and Django go through the same facts, with rules of their own (`src/parser/web-views.ts`). Every parameter is written `{name}`, with the type of its converter, and a search for `<int:id>` finds it too.

| | Flask | Django and REST framework |
|---|---|---|
| Routers | `Flask()`, `Blueprint()`, Flask-RESTful `Api()` | each list of `path()` / `re_path()` / `url()`, `SimpleRouter` / `DefaultRouter` |
| Prefixes | `register_blueprint`, also nested. Its `url_prefix` **replaces** the blueprint's own one (FastAPI adds both) | `include()` of a module, list or `router.urls`, `i18n_patterns` as `{language_code}/`; joined without adding slashes |
| Routes | `@x.route`, `@x.get`..., `add_url_rule`, `add_resource`, `@blp.route` on a class | `path(route, view)`; `router.register` gives list, detail and `@action` routes with `lookup_field`, `url_path` and `trailing_slash` |
| Methods | `methods=`, the class's `methods` or its method handlers, else `GET` | `require_http_methods` and the like, `@api_view`, the class's handlers with inherited and generic ones, limited by `http_method_names`; else `ANY`, as Django sends every method to the view |
| Parameters | the URL, and `request.args`, `form`, `json`, `headers`, `cookies`, `files` read by a constant name | the URL including the prefixes, and `request.GET`, `POST`, `query_params`, `data`, `headers`, `COOKIES`, `FILES` |
| `dependencies` | other decorators | other decorators, `permission_classes`, `*RequiredMixin` bases |
| Models | | `serializer_class`; fields of the serializer, those from `Meta.fields` typed `Model.field` |
| `mounted` | reachable from an app | reachable from `ROOT_URLCONF`; without that setting, any URLconf nobody includes is a root |

Views are found through imports, re-exports and star imports of packages, and base classes. A view from a library (`TemplateView`, `admin.site.urls`) is shown at the line of its URL. HEAD, OPTIONS and the PUT that Django's form views forward to `post` are left out. Not covered: included third-party URLconfs, blueprints registered in a loop, `get_serializer_class()`, nested REST framework routers, Flask-RESTX namespaces, marshmallow schemas, and Django modules that are imported from a folder other than the service `root` or `src`. `test/fixtures/fastapi-app`, `flask-app` and `django-app` were checked against the OpenAPI schema or URL maps of the running frameworks. When the extractor learns more, raise `signature` in `syncApi`, so that unchanged files are read again.

Semantic search (optional, `embeddings.enabled`): `codebase_exports.embedding` (`vector(N)`, HNSW cosine index) holds one embedding per export, made from its type, name (camelCase split), description and signature by an OpenAI-compatible `/embeddings` endpoint (LM Studio by default). The column is not in `schema.sql`: its size comes from the YAML and the `vector` extension (pgvector, image `pgvector/pgvector:pg18`) is only required when the feature is on, so `ensureEmbeddingSchema` (`src/db/embeddings.ts`) adds it. `codebase_meta.embedding_key` (model, dimensions, document prefix) drops and re-adds the column when one of them changes, which re-embeds everything. Exports are written without a vector (replacing a file's exports clears theirs) and `yarn index` / `--watch` then embeds the rows with `embedding IS NULL` in batches (`embedPending`), most important first; keyword search never waits for it. At query time `searchExports` takes the nearest `embeddings.candidateLimit` vectors above `minSimilarity`, adds them to the keyword candidates, gives them relevance +3 (the level of a name match, so `hooks.context.minRelevance` keeps them) and the similarity as a rank tiebreaker. Keyword matches and semantic matches add up, so a row found both ways ranks first. If the endpoint fails or times out (`queryTimeoutMs`), the search is keyword-only and the endpoint is skipped for `cooldownMs`. Only `match_internal_utilities` and the `UserPromptSubmit` context hook use it; docs, translations, GraphQL and endpoints stay keyword-only. Nomic models need task prefixes: set `documentPrefix: "search_document: "` and `queryPrefix: "search_query: "`.

Fuzzy (optional, `search.fuzzy.enabled`): for each query word of at least `minTokenLength` characters, `word <% entity_name` (trigram GIN index, threshold `pg_trgm.word_similarity_threshold` = `minSimilarity`, set per connection in `createPool`) adds names to the candidates, and a name that is only similar scores 2. Postgres has no BM25 or Lucene-style engine built in; extensions such as ParadeDB `pg_search` provide one and were left out to keep the stack plain PostgreSQL plus `pg_trgm`.

Duplicates: the same code is often indexed twice (nested service roots, copies). `searchExports` collapses rows with the same `entity_name` and `md5(signature)` inside the SQL, before the `LIMIT` and the per-service guarantee, so copies never take result slots; `attachCopies` then looks up the other locations of each returned export and sets `alsoIn` (`service:path`, within the `service` filter when one is given). A different signature under the same name is a different contract and is kept. Only the keyword search tool and the context hook collapse; `find_symbol` and the list tools still show every location.

Indexes: trigram GIN on `entity_name` for case-insensitive keyword lookup, `priority_score DESC`, and `(to_file, from_file)` on edges.

## 4. Pipelines

### A. Pre-tool synchronizer

Index state is kept aligned automatically, with no manual indexing step.

1. A prompt in Claude Code leads to an MCP tool call.
2. The MCP server syncs the index itself before each tool call (throttled by `sync.minIntervalMs`); before that this was a `PreToolUse` hook running `contract-rag hook sync`, see [`hooks.md`](./hooks.md).
3. The hook walks the workspace and compares each file's MD5 with `codebase_files`. Unchanged files are skipped.
   Each service root is walked once per sync and the list is shared by the code, docs, translation and GraphQL steps; docs use the same size + mtime check. When an extractor process fails (missing Python or .NET), its files keep their old rows and are stored without a hash, so they are retried: by the next `yarn index`, or by a running server after five minutes.
4. For changed files, Babel parses the AST and extracts exported interfaces. Imports are resolved through `tsconfig-paths`, and one transaction updates PostgreSQL.

### Generated descriptions (optional)

Search depends on descriptions, and many exports have no doc comment. `contract-rag enrich` lets the `llm` model write one from the source, most imported exports first. It is a separate command, because a sync holds a lock during tool calls and must stay fast.

- The text is stored in `codebase_generated_descriptions` with a hash of the definition, and shown in `codebase_exports.generated_description`. Keyword search, embeddings and triage use it only where there is no doc comment. Tools return it as `generatedDescription`, never as `description`: it is a guess of a model.
- When a file is indexed again, the sync puts a stored text back only if the hash still matches. After an edit the export has none until the next `enrich`, which only does what is missing.
- A run can be stopped at any time. `--dry-run` shows how much there is to do, `--limit=N` does a part, `--clear` removes all of it. `index --reset` keeps the stored texts, so indexing again restores them; `--reset-all` deletes them.
- Source code leaves the machine only with `enrich.allowRemote: true`.

Usage: [`enrich.md`](./enrich.md). [`evaluation.md`](./evaluation.md) has the measurement behind it.

### B. Local LLM triage and context compression

For a call such as `match_internal_utilities(query: "currency conversion")`:

1. **Tier 1, database scan.** Keyword match over code definitions. A `CASE WHEN` boosts local utility layers (`/utils/`, `/hooks/`). Return the top 12 rows.
2. **Tier 2, compression.** The rows go to a small model that reads the signatures and descriptions: by default LM Studio (`http://localhost:1234/v1`) running a local model (Qwen 2.5 Coder 3B/7B), or any OpenAI-compatible endpoint, or the Anthropic API (`triage.provider`, see `configuration.md`). A hosted provider sees the candidates' signatures and descriptions, so the default stays local.
3. **Contract return.** The model drops noise, stale interfaces and incompatible utilities, and returns the top 2-3 contracts to Claude Code.
4. **Fallback.** If the model is offline, out of memory, rate limited or rejects the key, skip triage and return the raw, priority-ordered rows. The call never fails because of the LLM.

### C. Dynamic JSON resources

Instead of static Markdown docs, the server exposes MCP resources such as `codebase://exports/high-priority`. Each read runs a live PostgreSQL query and returns a JSON manifest of interfaces.

### D. Prompts

`reuse-check`, `impact` and `unused-code` (`src/server/prompts.ts`) are ready-made workflows over the tools. Claude Code lists them as `/mcp__contract-rag__<name>`.

### E. Protocol

The server uses the MCP TypeScript SDK v2 and serves the 2026-07-28 protocol and older clients from one factory (`createMcpServer`). HTTP is stateless: one server instance per request over the shared pool. State that outlives a request (the sync gate, running checks) belongs to the process, not to a session. `match_internal_utilities` and `find_symbol` carry `anthropic/alwaysLoad`, so Claude Code does not defer them.

Not used on purpose: the Tasks extension (`run_check` answers `running` and `check_results` polls, which works with every client), MCP Apps (no UI), and Roots, Sampling and Logging (deprecated in 2026-07-28).

## 5. Intended benefits

- **Token reduction:** only typed interface objects are sent, never code bodies (target 90%+ vs. raw files).
- **Local data:** implementation source never leaves the machine; external models only see contracts.
- **Automatic freshness:** the hook keeps the graph current on every prompt.

## 6. Open points

Resolved:

- Hook cost: size+mtime pre-check skips reading unchanged files (`sync.mtimePrecheck`). A file watcher would remove the remaining stat walk.
- Triage output is validated; the model returns indexes only and any failure falls back to the Tier 1 rows.
- `priority_score` = folder weight + per-importer bonus (capped) + optional field-usage bonus (capped, off by default), all set in YAML (`ranking:`). The field-usage bonus is a correlated subquery in `recomputePriority`: Postgres rejects a `FROM`-clause join that references the `UPDATE` target, and that error rolls back the whole sync transaction, leaving the index empty.
- Python extraction now includes module-level constants, `__all__` support, function-level imports, type annotations in function signatures, and type aliases (PEP 526).
- C# extraction now includes nested types (up to depth 3) and extension method detection.

Still open: cross-service edges (requires significant design for detection mechanisms), C# `global using`, file watcher for hooks (requires separate daemon process). See [`polyglot-spec.md`](./polyglot-spec.md).

## 7. Configuration

All tunables, including the PostgreSQL schema name, are in `contract-rag.yaml`: [`configuration.md`](./configuration.md).
