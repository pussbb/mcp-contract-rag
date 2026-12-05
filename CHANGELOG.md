# Changelog

## 0.2.0

### Breaking

- MCP tools merged, old names are gone. `get_importers` and `get_dependencies` are now `get_imports` (`direction`), `list_files` is part of `find_file` (`service` + `prefix`), `search_by_type` is the `type` argument of `match_internal_utilities`. Re-run `install-skill` and `install-hooks` in every project, and update any `permissions.allow` entries for the old tool names.
- List results that hit the row cap come back as `{truncated, max, results}` instead of a bare array.
- `search_documents` returns snippets (top 5 by default, `docs.resultLimit`) instead of full document text.
- `install-hooks` no longer installs the `PreToolUse` sync hook; the MCP server syncs the index itself (`sync.onToolCall`, `sync.minIntervalMs`). Re-running `install-hooks` removes the old entry.
- Database schema version 9 (adds a lowercase name index); applied automatically.

### Added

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
