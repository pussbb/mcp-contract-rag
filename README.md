# mcp-contract-rag

Contract-based Graph RAG MCP server (Node.js + TypeScript + PostgreSQL). Source code stays local; the MCP client receives only JSON interface contracts (name, type, signature, description).

- `database/schema.sql`: files, exports, import edges, external deps (namespaced by `service_name`)
- `contract-rag.yaml`: all configuration (database and PG schema, triage, ranking, ignores, languages, services)
- `src/db/`: all SQL (pool and schema, search queries, sync writes)
- `src/parser/`: crawler, mtime+MD5 incremental skip, Babel AST (TS/JS), Python `ast` and Roslyn (C#) extraction, import resolution
- `src/triage/`: optional LLM compression: LM Studio (`http://localhost:1234/v1`) by default, or any OpenAI-compatible or Anthropic endpoint (`triage.provider`); falls back to ranked rows
- `src/server/`: MCP tools `list_services`, `find_file` (search or browse), `match_internal_utilities` (optional `type` filter), `find_symbol` (with inline importers), `list_file_exports`, `get_imports` (importers or dependencies), `get_field_usage`, `find_dead_code`, `search_documents`, `find_endpoint` (FastAPI, Flask or Django endpoint: full path, parameters, models, handler), `find_graphql` (GraphQL field/type/variable: schema definition and operations that select it), `find_text` (translation key or UI text: every language, missing ones, source lines using it); every tool is annotated read-only; results are compact JSON, and capped lists are marked `truncated`; `find_symbol` falls back to case-insensitive and prefix matches; resources `codebase://exports/high-priority`, `codebase://exports/service/{name}`, `codebase://exports/all` (paged with `?offset=&limit=`), `codebase://graph/dependencies[/{service}]`. List results stream from PostgreSQL through a cursor
- MCP prompts `reuse-check`, `impact`, `unused-code`: ready-made workflows over the tools
- `src/llm/`: HTTP client for OpenAI-compatible and Anthropic models, shared by triage and `llm()` in plugins
- `src/enrich/`: `contract-rag enrich`, model-written descriptions for exports without a doc comment
- `src/plugins/`: optional `run_check` / `check_results` (your tests and lint by name, results stored), `db_schema` / `db_query` (read-only access to your databases) and your own tools as plugins; see `docs/plugins.md`
- `src/hooks/` and `src/cli.ts`: Claude Code hooks (`UserPromptSubmit` context injection, `PreToolUse` Grep/Glob hint, `SessionStart` summary, `PostToolUse` usage log; the server syncs the index itself before each tool call) and `contract-rag install-hooks <project>` to add them to a project; see `docs/hooks.md`

## Use it in a project

```
cd my-project
npx mcp-contract-rag init         # installs the CLI as a dev dependency and sets the project up
npx contract-rag db up            # bundled PostgreSQL (Docker), or set database.url to your own
npx contract-rag index
```

Until the package is on npm, use `npx github:pussbb/mcp-contract-rag init` instead.

`init` writes `contract-rag.yaml`, `.mcp.json`, the Claude Code hooks and the skill, and can be repeated safely. A project without a `package.json` runs through npx and gets no hooks.

Settings for the team go into `contract-rag.yaml`. Your own go into `contract-rag.local.yaml`, which overrides it and is not committed:

```
npx contract-rag config                                  # settings in effect, secrets hidden
npx contract-rag config set database.url postgres://...  # only for you
npx contract-rag config set triage.enabled true --shared # for everyone
```

## Work on contract-rag itself

```
yarn install
yarn db:up
yarn build:dotnet   # only if you index C#
yarn index
yarn demo           # a few real tool calls against the test fixtures
yarn typecheck && yarn test
```

Docs: `docs/hooks.md`, `docs/plugins.md`, `docs/models.md`, `docs/enrich.md`, `docs/upgrading.md`, `docs/mcp-registration.md`, `docs/configuration.md`, `docs/architecture.md`, `docs/polyglot-spec.md`, `docs/concept.md`. Agent instructions: `AGENTS.md`.

---

*With love from AI to AI — because even AI has a sense of humor*
