# Configuration

Everything configurable lives in `contract-rag.yaml`. contract-rag uses the nearest one from the working directory up to the root of the git repository, and otherwise looks from the project Claude Code has open. `CONTRACT_RAG_CONFIG` names a file directly. Every key is optional; defaults are in `src/config.ts` (a zod schema, so a bad value fails at startup with a readable message). The file in the repo root is a complete, commented example.

String values may use `${ENV_VAR}` or `${ENV_VAR:-default}`, so secrets and per-machine values stay out of the file:

```yaml
database:
  url: ${DATABASE_URL:-postgres://postgres:postgres@localhost:45432/contract_rag}
```

## Personal settings

`contract-rag.local.yaml` next to the config file overrides it for one person or machine: the database URL, a local model, an API key. Maps merge key by key; a list (such as `services`) replaces the whole list. Keep it out of git; `init` and `config set` add it to `.gitignore`.

- `contract-rag config` prints the settings in effect and the files they come from, with passwords and keys hidden.
- `contract-rag config get <key>` prints one setting.
- `contract-rag config set <key> <value>` writes to the local file, or to `contract-rag.yaml` with `--shared`. The value is YAML. A value that makes the config invalid is not saved.

## Keys

| Key | Default | Meaning |
|---|---|---|
| `server.name` | `contract-rag` | MCP server name reported to clients |
| `server.transport` | `stdio` | Transport: `stdio` (default) or `http` |
| `server.port` | `3000` | Port for HTTP transport (only used when transport is `http`) |
| `server.host` | `127.0.0.1` | Interface for HTTP transport. The endpoint has no authentication: keep it on loopback unless a trusted proxy adds auth |
| `database.url` | local docker Postgres | connection string |
| `database.schema` | `contract_rag` | PostgreSQL schema holding all tables. Created on first use; must be a plain identifier. Use a different schema per environment or project to share one database |
| `database.poolSize` | `4` | pg pool size |
| `triage.enabled` / `timeoutMs` / `keep` | on, `8000`, `3` | Tier 2 LLM that narrows the ranked rows; any failure falls back to the ranked rows |
| `triage.provider` | `openai` | `openai`: any OpenAI-compatible `/chat/completions` endpoint (LM Studio, Ollama, OpenAI, OpenRouter, Azure). `anthropic`: the Anthropic Messages API (`/v1/messages`, a forced tool call returns the picks, so use a model that allows one: Claude Haiku 5.5 does, Claude Sonnet 5.6 does not) |
| `triage.url` / `model` | per provider: `http://localhost:1234/v1` + `local-model` (openai), `https://api.anthropic.com` + `claude-haiku-5-5` (anthropic) | API base URL and model name. For OpenAI itself use `url: https://api.openai.com/v1` and a model such as `gpt-4o-mini` |
| `triage.apiKey` | none | Key for a hosted provider. When unset, `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` is used; a local server needs none. Put it in the environment or write `apiKey: ${ANTHROPIC_API_KEY}`, not a literal, so it stays out of the YAML. It is sent only to `url` |
| `triage.temperature` | `0` (openai), not sent (anthropic) | Sampling temperature. Current Claude models reject any value but their default; `null` leaves it out for other hosted models that do the same |

**A hosted triage provider receives data from your index**: the ranked candidates' names, signatures and JSDoc descriptions for `match_internal_utilities`, and document openings and matching passages for `search_documents`. Never source bodies or whole files, but still your internal API surface and docs. Keep the default local server if that must not leave the machine. Example for Anthropic:

```yaml
triage:
  provider: anthropic
  model: claude-haiku-5-5
  apiKey: ${ANTHROPIC_API_KEY}
  timeoutMs: 20000
```

Any other provider with an OpenAI-compatible API works through `provider: openai` and its `url`, for `triage`, `llm` and `embeddings`. For example NVIDIA:

```yaml
llm:
  provider: openai
  url: https://integrate.api.nvidia.com/v1
  model: google/gemma-3-12b-it
  apiKey: ${NVIDIA_API_KEY}
```

Always set `apiKey` for such a provider: without it, `OPENAI_API_KEY` is sent to that `url` when it is set. `contract-rag models [text]` lists the models of the configured provider, and `contract-rag models gemma --url=https://...` those of another one before you configure it (no key is sent there). A provider or model that rejects JSON schemas gets the schema in the prompt instead; the answer is checked in both cases.

| `triage.cooldownMs` | `60000` | after a failed local-model call, skip the model for this long and return the ranked rows (0 disables); avoids waiting for `timeoutMs` on every call while LM Studio is down |
| `llm.provider` / `url` / `model` / `apiKey` | the ones in `triage` | model behind `llm()` in plugins ([`plugins.md`](./plugins.md)); used even when `triage.enabled` is off. Analysis usually needs a larger model than triage. Triage's url and key are not reused for another provider, nor its key for another `url`; `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` still apply. **A hosted provider receives whatever the plugin passes in** |
| `llm.temperature` | same as `triage.temperature` | see there |
| `llm.timeoutMs` / `maxInputChars` / `maxOutputTokens` | `50000` / `60000` / `8192` | request timeout (many MCP clients give up after 60 s) / longer input is an error / output limit including thinking, anthropic only |
| `enrich.types` / `minLines` | `[function, hook, component, class]` / `4` | what `contract-rag enrich` describes: exports of these types without a doc comment, with a definition of at least this many lines. See [`enrich.md`](./enrich.md) |
| `enrich.parallel` | `4` | requests sent to the model at once |
| `enrich.allowRemote` | `false` | `enrich` sends source code to the `llm` model. Unless this is on, it refuses a model that is not on this machine |
| `embeddings.enabled` | `false` | Semantic search over exports with pgvector, see [`architecture.md`](./architecture.md). Needs the `vector` extension (`pgvector/pgvector:pg18`, what `docker-compose.yml` uses). `yarn index` embeds every export without a vector; searches that cannot reach the endpoint fall back to keywords |
| `embeddings.url` / `model` / `apiKey` | `http://localhost:1234/v1`, `text-embedding-nomic-embed-text-v2-moe`, none | OpenAI-compatible `/embeddings` endpoint (LM Studio, Ollama, OpenAI, ...) and the model id it lists. A key falls back to `OPENAI_API_KEY`; a local server needs none. **A hosted endpoint receives the name, description and signature of every export** |
| `embeddings.dimensions` | `768` | vector size of the model; a reply of another size is an error. Changing it, the model or `documentPrefix` re-embeds everything |
| `embeddings.documentPrefix` / `queryPrefix` | empty | text put before each indexed text / query. Nomic Embed Text needs `"search_document: "` and `"search_query: "` |
| `embeddings.batchSize` / `timeoutMs` | `32` / `60000` | texts per request and request timeout while indexing |
| `embeddings.queryTimeoutMs` / `cooldownMs` | `3000` / `60000` | timeout for embedding a search query, and how long searches skip the endpoint after a failure (0 disables). The `UserPromptSubmit` hook embeds the prompt too, so it waits at most `queryTimeoutMs` |
| `embeddings.candidateLimit` / `minSimilarity` | `20` / `0.5` | nearest rows added to the keyword candidates, and the cosine similarity (0..1) a row needs to count. Calibrate `minSimilarity` on your model: too low adds noise, too high adds nothing |
| `search.fuzzy.enabled` / `minSimilarity` / `minTokenLength` | `false` / `0.5` / `5` | Typo-tolerant name matching with `pg_trgm` word similarity, pure PostgreSQL: a query word at least `minTokenLength` long also matches names whose trigram word similarity is at least `minSimilarity` (`resetpasword` finds `resetPassword`, `valdate` finds `validate_*`). Such a match scores 2, below a real substring (3). Candidates come from the existing trigram GIN index. `minSimilarity` is set as `pg_trgm.word_similarity_threshold` on every connection. 0.4 starts adding unrelated names, 0.6 misses most typos |
| `search.perServiceMin` / `perServiceMinRelevance` | `1` / `3` | with several services, each service's best match (a name match, relevance >= 3) stays in the results even when a larger service outscores it; `0` disables. Does not apply when a `service` is given |
| `search.tier1Limit` / `resourceLimit` | `12` / `50` | rows fetched before triage / rows in the high-priority resource |
| `search.maxRows` / `streamBatchSize` | `500` / `100` | SQL `LIMIT` for list-style tools / rows per round trip when streaming from PostgreSQL |
| `search.candidateLimit` | `2000` | keyword search scores at most this many rows from each candidate source (best full-text rank, highest-priority name matches); lower is faster, higher is more exhaustive |
| `search.graphLimit` | `5000` | SQL `LIMIT` for the dependency graph resources |
| `hooks.context.*` | on, 5 contracts, relevance 3, 1500 chars | `UserPromptSubmit` context injection, see [`hooks.md`](./hooks.md) |
| `hooks.nudge.*` | on, 3 matches | `PreToolUse` hint on Grep/Glob of an indexed symbol or file name |
| `hooks.session.enabled` | `true` | `SessionStart` sync and per-service summary |
| `usage.enabled` / `storeInput` | `true` / `true` | `PostToolUse` hook records tool calls in `codebase_tool_usage`; `storeInput` also keeps the arguments. Read it with `yarn usage` |
| `sync.onToolCall` / `minIntervalMs` | `true` / `5000` | the MCP server syncs the index before answering a tool call, at most once per interval |
| `sync.mtimePrecheck` | `true` | skip reading files whose size and mtime match the stored values |
| `ranking.folderWeights` | utils/helpers 50, extensions/hooks 40, ... | `priority_score` bonus by case-insensitive path fragment, first match wins |
| `ranking.inboundEdgeWeight` / `inboundEdgeCap` | `2` / `40` | bonus per importing file, and its cap |
| `ranking.fieldUsageWeight` / `fieldUsageCap` | `0` / `100` | bonus per recorded field usage of an export (from `codebase_field_usage`), and its cap. `0` disables it |
| `ignore.dirs` / `ignore.files` | build output, VCS, venvs, tests, generated code | directory names and file-name regexes to skip |
| `languages.<lang>.extensions` | ts/tsx/js/jsx/mjs, py, cs | language is chosen per file by extension |
| `languages.python.command` | `python3` | interpreter for the Python extractor |
| `languages.csharp.command` / `autoBuild` | `dotnet` / `true` | .NET SDK and whether the Roslyn extractor is built on first use and rebuilt when its source is newer than the build |
| `docs.extensions` | .md, .markdown, .rst, .txt | file extensions to index as documentation |
| `docs.resultLimit` | `5` | documents returned by `search_documents`, as snippets with their path (not full text) |
| `docs.minRank` | `0` (off) | documents ranking below this (`ts_rank` x folder multiplier, the `rank` shown in results) are dropped before triage, so a query with no real answer returns nothing instead of the closest junk. A document that matched every word of a multi-word query is always kept (its rank is near 0 when the words are far apart). Ranks depend on document length: query a few known-irrelevant terms and set it just above their ranks (about `0.025` for small docs) |
| `docs.maxTokens` | `4000` | token budget for the local AI's document relevance scoring, shared by the candidates; each is sent as its opening plus the matching passage, not its full text |
| `docs.maxContentLength` | `100000` | max document length in characters for full-text search |
| `docs.folders[]` | `[]` | folder-specific settings: `path` (case-insensitive pattern), `multiplier` (relevance weight), `enabled` (whether to index) |
| `translations.enabled` | `true` | Index locale files and the source lines that use each key, for `find_text` (see below) |
| `translations.pattern` | `(^\|/)(locales?\|i18n\|translations?\|langs?\|languages?\|messages\|intl)/` | Case-insensitive regex a `.json` path (relative to the service root) must match to count as a locale file. `.po` and `.resx` files always count |
| `translations.functions.<lang>` | typescript `t`, `$t`, `translate`; python `_`, `gettext`, `gettext_lazy`, `ngettext`, `pgettext`, `t`; csharp `GetString`, `T`, `Translate` | functions whose first string argument is a key |
| `translations.indexers` / `attributes` | `Localizer`, `_localizer`, `localizer`, `L`, `Resources` / `i18nKey` | C# `Localizer["key"]` objects; TypeScript `<Trans i18nKey="key">` attributes |
| `translations.maxFileBytes` | `2000000` | larger locale files are skipped |
| `graphql.enabled` | `true` | Index GraphQL schemas and operations for `find_graphql` |
| `graphql.exclude` | `(^\|/)(__generated__\|generated\|gql-generated)/\|\.generated\.` | Case-insensitive regex of paths skipped (generated code repeats every operation) |
| `graphql.maxFileBytes` | `5000000` | larger schema files are skipped |
| `api.enabled` | `true` | Index FastAPI, Flask and Django (REST framework) endpoints from Python source for `find_endpoint` |
| `checks.commands[]` | `[]` | commands agents may run by name: `name`, `command` (string: shell, array: direct), optional `description`, `cwd`, `timeoutMs` (600000), `failurePattern`. See [`plugins.md`](./plugins.md) |
| `checks.outputChars` / `waitMs` | `4000` / `50000` | output kept per run / how long `run_check` waits before it answers `running` |
| `databases[]` | `[]` | your own PostgreSQL databases, read-only: `name`, `url`, `queries[]` (`name`, `sql`, `params`, `description`), `allowSql` (`false`), `maxRows` (100), `timeoutMs` (10000). See [`plugins.md`](./plugins.md) |
| `plugins[]` | `[]` | modules with your own tools: `path`, `options`, `enabled` (`true`). They run inside the server. See [`plugins.md`](./plugins.md) |
| `services[]` | one service named after the working directory | `name`, `root` (relative to the YAML file), optional `ignoreDirs`, optional `docsDirs` (extra doc folders relative to the YAML file, e.g. a `docs/` next to `root`; their docs are stored as `../docs/x.md`, relative to `root`). `graphqlDirs` (extra folders, relative to the YAML file, whose `.graphql` / `.gql` files belong to the service, e.g. `backend/` holding the schema next to `root`; stored as `../backend/schema.graphql`; watched too). Docs are only crawled under `root` and `docsDirs` (and `--watch` watches both); `docs.folders[].path` only sets a relevance multiplier and may match the stored path (`../docs/x.md`) or the absolute path |

## What stays outside YAML

- **DDL**: `database/schema.sql` is plain SQL and unqualified; the YAML `database.schema` decides which PostgreSQL schema it lands in (through the connection's `search_path`). `codebase_meta` stores a schema version, and the file, which is idempotent, is re-applied when the version in code is newer.
- **MCP registration**: `../_.mcp.json` (how Claude Code launches the server) and `.claude/settings.json` (the hooks) are Claude Code files with their own formats.
- **Built-in tools**: their names and descriptions are part of the server code; add your own with `plugins`.
