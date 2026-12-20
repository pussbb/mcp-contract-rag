# Changelog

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
