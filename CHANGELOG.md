# Changelog

## Unreleased

What to do when you upgrade: `docs/upgrading.md`.

### Added

- Plugins can process data with a model (`llm()`, new `llm` config section), read the configured databases (`queryDatabase`) and keep their own tables (`migrations`, `store`). See `docs/plugins.md`.
- Plugin templates `summarize-errors` (errors grouped by cause) and `unused-code` (unused exports also inside imported files, with history and a Markdown report): `contract-rag new-plugin <file> <template>`.
- `contract-rag enrich`: the configured model describes exports without a doc comment, so that search finds them. Local models only unless `enrich.allowRemote` is set. Results show the text as `generatedDescription`. Schema version 14, applied automatically; it rebuilds the search index once.
- `plugins[].enabled`, `contract-rag plugins enable|disable <name>`, and `contract-rag plugins remove <name>`, which also deletes the plugin's tables.
- `contract-rag models [text] [--url=...]` lists and searches the models of a provider.
- `find_endpoint` covers Flask (blueprints, class-based views, Flask-RESTful) and Django (URLconfs, class-based views, REST framework routers and serializers), next to FastAPI. Python files are read again once on the next sync.
- `find_graphql` returns `implementedIn` for Pothos schemas: the file and line of a field's resolver, or of a type. TypeScript files are scanned for GraphQL again once on the next sync.
- Models that reject JSON schema output work for triage and `llm()`: they get the schema in the prompt. A configured `url` may end in `/models` or another endpoint.

### Changed

- `new-plugin` adds the plugin to `contract-rag.yaml`.

### Fixed

- `find_endpoint` left out the `dependencies=` of a FastAPI app, `APIRouter` or `include_router`, so a protected endpoint could look public.
- `triage.provider: anthropic` sent `temperature: 0` by default, which current Claude models reject, so every search fell back to the unfiltered rows. It is no longer sent unless you set it.

## 0.3.0

### Breaking

- The HTTP transport is stateless. `server.maxSessions` and `server.sessionIdleMs` are gone (old config files still load, the keys are ignored) and `/health` no longer reports `activeSessions`.
- `install-hooks --allow-tools` writes one rule per built-in tool instead of `mcp__contract-rag`, which would also allow plugin tools and `run_check`. **Projects set up earlier keep the broad rule until you re-run `install-hooks --allow-tools`**; do that before you configure checks, databases or plugins.
- Schema version 13 (`codebase_check_runs`), applied automatically.
- `contract-rag.yaml` is also found from a subdirectory, up to the root of the git repository. Before, a subdirectory without a config ran on the defaults.

### Added

- npm package with the `contract-rag` command. `npx mcp-contract-rag init` installs it in a project and writes the config, `.mcp.json`, hooks and skill, without absolute paths.
- `contract-rag.local.yaml`: personal settings that override `contract-rag.yaml`, and `contract-rag config` to show and change settings.
- `contract-rag db up|down` for the bundled PostgreSQL.

- MCP 2026-07-28 through the TypeScript SDK v2. Older clients still work, over stdio and HTTP.
- Checks: `run_check` and `check_results` tools and `contract-rag check`, for the project's own tests and lint.
- Databases: `db_schema` and `db_query`, read-only access to the project's PostgreSQL databases.
- Plugins: your own tools in a JavaScript module (`plugins:`, `contract-rag new-plugin`, `contract-rag plugins`). See `docs/plugins.md`.
- Prompts `reuse-check`, `impact` and `unused-code`.
- `match_internal_utilities` and `find_symbol` are loaded up front in Claude Code instead of behind the tool search.

### Changed

- A sync with nothing to do is about three times faster: one directory walk per service, and unchanged docs are no longer read.
- Shorter server instructions and project skill. Re-run `install-skill`.

### Fixed

- A failing Python or C# extractor no longer replaces the exports of its files with nothing until each file is edited.
- The C# extractor runs on machines that only have a newer .NET than the one it targets.
- `find_file` with `query` and `prefix` applied the prefix after the row limit and could miss files.
- `index --reset` and `--reset-all` now delete indexed docs too.
- The stdio server shuts down cleanly when the client disconnects.
- `yarn demo` works; its script was missing.
- An empty section in the config (`search:`) means the defaults instead of an error.

## 0.2.0

### Breaking

- MCP tools merged, old names are gone. `get_importers` and `get_dependencies` are now `get_imports` (`direction`), `list_files` is part of `find_file` (`service` + `prefix`), `search_by_type` is the `type` argument of `match_internal_utilities`. Re-run `install-skill` and `install-hooks` in every project, and update any `permissions.allow` entries for the old tool names.
- List results that hit the row cap come back as `{truncated, max, results}` instead of a bare array.
- `search_documents` returns snippets (top 5 by default, `docs.resultLimit`) instead of full document text.
- `install-hooks` no longer installs the `PreToolUse` sync hook; the MCP server syncs the index itself (`sync.onToolCall`, `sync.minIntervalMs`). Re-running `install-hooks` removes the old entry.
- Database schema version 12 (lowercase name index, translation, GraphQL and API tables); applied automatically.

### Added

- Optional typo-tolerant keyword search (`search.fuzzy`, off by default): `pg_trgm` word similarity finds names close to a query word, so `resetpasword` finds `resetPassword`. Pure PostgreSQL, no new extension or image.
- `match_internal_utilities` (and the context hook) return copies of one export once: rows with the same name and signature, e.g. the same code indexed under nested service roots, are collapsed before the limit, and the other locations are listed in `alsoIn` (`service:path`). A different signature under the same name stays a separate result.
- Optional semantic search for `match_internal_utilities` and the context hook: pgvector embeddings of exports from an OpenAI-compatible endpoint (LM Studio, Nomic Embed Text v2), merged with the keyword candidates. Settings under `embeddings:` (off by default). `docker-compose.yml` and CI now use `pgvector/pgvector:pg18`; run `docker compose pull postgres && yarn db:up` to switch an existing database (same data volume).
- `find_endpoint` tool and FastAPI index: routes with full paths (router and `include_router` prefixes resolved across files), summary, description, tags, parameters, dependencies, request/response models with fields, handler file:line, from Python source without running the app. Setting `api.enabled`. Schema version 12.
- `find_graphql` tool and GraphQL index: schema types, fields and enum values from `.graphql`/`.gql` files, and the fields and variables selected by operations in those files and in `gql`/`graphql` templates (TypeScript) and `gql("""...""")` (Python), with file and line. Settings under `graphql:`, and `services[].graphqlDirs` for schemas outside the service root; generated folders are excluded. New dependency `graphql`.
- `find_text` also reads conditional keys: `t(cond ? 'a.b' : 'c.d')` records both.
- `find_text` tool and translation index: locale files (JSON, gettext `.po`, .NET `.resx`) as key -> text per language, plus the source lines using each key (`t()`/`i18nKey` in TS, `_()`/`gettext` in Python, `Localizer[]`/`GetString` in C#). Settings under `translations:`. Schema version 10. The Grep nudge points at it for dotted key patterns.
- Hooks: `nudge` (`PreToolUse` on Grep/Glob points at indexed symbols and files), `session` (`SessionStart` syncs and summarizes the index, warns about an outdated skill). Both skip hints already shown in the session.
- All tools declare read-only annotations and titles; `install-hooks --allow-tools` adds the permission rule.
- `find_symbol` returns the first importers inline and falls back to case-insensitive and prefix matches.
- `yarn build` compiles to `dist/`; `install-hooks` and `claude mcp add` use it while it is current (hooks start ~5x faster). `yarn install` builds it (`prepare`).
- `index --watch` keeps the index current while it runs.
- Search: each service's best name match is kept in cross-service results (`search.perServiceMin`); the local-model triage has a circuit breaker (`triage.cooldownMs`).
- Usage: total response bytes per tool, and `hook:nudge` counts.
- Tool-selection eval set (`evals/`, `docs/evaluation.md`), GitHub Actions CI.

### Changed

- Compact JSON responses without null fields; shorter tool descriptions and a single source for routing guidance (server instructions).

## 0.1.0

First version: indexer (TypeScript, Python, C#), PostgreSQL storage, MCP server, Claude Code hooks.
