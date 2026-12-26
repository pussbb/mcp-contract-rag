# Checks, databases and plugins

Three ways to give agents more than the code index. All are off until you add them to `contract-rag.yaml`, and all SQL behind them lives in `src/db/`.

| You want | Use | Tools |
|---|---|---|
| Agents run your tests or lint and look up the last result | `checks:` | `run_check`, `check_results` |
| Agents read table layouts and rows of your own PostgreSQL databases | `databases:` | `db_schema`, `db_query` |
| Anything else | `plugins:` with a small JavaScript module | your own |

After a change, `contract-rag plugins` loads everything and lists the tools, or says why a plugin failed. Restart the MCP server to pick up changes.

## Checks

```yaml
checks:
  commands:
    - name: test
      command: yarn test            # a string runs through the shell
      description: unit and end-to-end tests
    - name: types
      command: [yarn, typecheck]    # an array runs the program directly
      cwd: ./frontend               # relative to this file
      timeoutMs: 120000
```

- The agent passes only a check **name**. It cannot change the command or add arguments.
- `run_check` returns the status (`passed`, `failed`, `timeout`, `error`), the failing lines and the end of the output. After `checks.waitMs` (50 s) it answers `running` and the run continues; `check_results` has the result later. Calling a check that is already running joins that run.
- `check_results` runs nothing. `outdated: true` means an indexed file was added or changed after that run started. A deleted file alone does not set it.
- `failurePattern` (a regular expression per output line) finds the failing lines. The default covers node:test, TAP, Jest, Vitest, pytest, Go, tsc and dotnet.
- `contract-rag check [name...]` runs checks from a terminal, a git hook or CI, stores the results in the same place, and exits 1 when one does not pass.

The newest 20 runs per check are kept in `codebase_check_runs`.

## Databases

```yaml
databases:
  - name: app
    url: ${APP_DATABASE_URL}
    queries:
      - name: recent_errors
        description: last errors of one service
        sql: SELECT created_at, message FROM errors WHERE service = $1 ORDER BY created_at DESC LIMIT 20
        params: [service]
    allowSql: false                 # true: the agent may write its own SELECT
```

`db_schema` lists tables with their columns. `db_query` runs a saved query, or free SQL where `allowSql` is on. Each call is one reading statement in a `READ ONLY` transaction with a timeout (`timeoutMs`, 10 s) and a row cap (`maxRows`, 100); long cells are cut at 1000 characters.

**Use a database role that may only read what agents should see.** The read-only transaction stops writes, but a superuser can still read server files and call functions with side effects from a `SELECT`. Everything returned goes to the model, so keep personal data and secrets out of reach of that role. Only PostgreSQL is supported.

## Your own plugin

```
contract-rag new-plugin ./rag-plugins/mine.mjs [example|summarize-errors|unused-code]
```

writes a plugin from [`templates/plugin/`](../templates/plugin) and adds it to `plugins` in `contract-rag.yaml`. After a restart of the MCP server its tools are listed next to the built-in ones, and its `instructions` line is part of the server instructions, so agents know about it without further setup.

| Template | Tools |
|---|---|
| `example` | `largest_modules`: a query on the index |
| `summarize-errors` | `summarize_errors`: errors from a log file or a database, grouped by cause with `llm()`. Needs `options` |
| `unused-code` | `unused_code`, `unused_code_report`: unused exports, with history in its own tables |

The entry in the YAML file:

```yaml
plugins:
  - path: ./rag-plugins/mine.mjs    # relative to this file
    options: { limit: 5 }           # passed as `options`
```

A plugin default-exports a function that gets an API object and returns its tools:

```js
export default ({ z, query, options, services, baseDir, log }) => ({
  name: 'coverage',
  tools: [{
    name: 'coverage_of',
    description: 'Test coverage of one file. Use before adding tests.',
    inputSchema: z.object({ path: z.string() }),
    readOnly: true,
    async run({ path }) { /* return any JSON value, or throw */ },
  }],
});
```

| Field | Meaning |
|---|---|
| `z` | the server's zod, for `inputSchema`; the plugin needs no dependencies |
| `query(sql, params)` | reads the contract-rag index (tables in `database/schema.sql`): one read-only statement, at most 1000 rows, 10 s |
| `queryDatabase(name, sql, params)` | the same for one of your `databases`. `allowSql` does not apply: it limits the agent, not your code |
| `llm({ system, input, schema, signal })` | asks a model, see below |
| `store.query(sql, params)` | reads and writes the plugin's own tables, see below |
| `services`, `baseDir`, `options` | indexed services with absolute roots, the folder of the YAML file, your settings |
| `log(message)` | writes to stderr. Never use `console.log`: stdout carries the protocol |
| `readOnly` | set it only when the tool changes nothing; clients may then run it without asking |
| `needsIndex` | sync the index before each call |
| `migrations` (on the plugin) | SQL that creates the plugin's own tables |
| `instructions`, `close()` (on the plugin) | an extra line for the server instructions; cleanup at shutdown |

The types are in [`src/plugins/types.ts`](../src/plugins/types.ts). Tool names are snake_case and must not clash with another tool. A plugin that fails to load is logged and skipped; the server still starts.

### `llm()`: let a model process data

```js
const { groups } = await llm({
  system: 'Group these errors by root cause.',
  input: rows,                       // text or any JSON value
  schema: z.object({ groups: z.array(z.object({ cause: z.string(), ids: z.array(z.number()) })) }),
  signal,                            // from run(args, { signal })
});
```

Use it where a model reads a lot and returns a little: condensing logs, labelling many items. For a judgement on code, let the agent decide; it is the stronger model.

- The model comes from the `llm` section and falls back to `triage` ([`configuration.md`](./configuration.md)). **With a hosted provider, `input` leaves your machine.**
- The answer is checked against `schema`. A model that is down, too slow, cut off or off-schema makes `llm()` throw. Catch it and return the raw data, as `summarize-errors` does.
- Input over `llm.maxInputChars` is an error. Select or shorten the data first.
- Let the model return ids, and count and look up in code: small models miscount and rewrite text.
- In `schema`, prefer `.nullable()` to `.optional()`, and an array of `{ key, value }` to `z.record()`: hosted providers reject or drop the others.

### `migrations` and `store`: keep data

```js
export default ({ z, store }) => ({
  name: 'notes',
  migrations: [
    'CREATE TABLE notes (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, body TEXT NOT NULL)',
    'ALTER TABLE notes ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now()',
  ],
  tools: [{
    name: 'add_note', description: '...', inputSchema: z.object({ body: z.string() }),
    run: ({ body }) => store.query('INSERT INTO notes (body) VALUES ($1) RETURNING id', [body]),
  }],
});
```

- The tables live in the contract-rag database, in a schema per plugin: `<database.schema>_plugin_<name>`. Unqualified names cannot reach the index tables; read those with `query`. Your own `databases` stay read-only.
- Migrations run before the first `store.query`, each once and in order, in one transaction: if one fails, none is applied. `plugin_migrations` records them.
- Append new migrations. Editing or removing one that was applied is an error.
- Each `store.query` is its own transaction. To change several tables at once, use one statement with `WITH`, as `unused-code` does.
- `contract-rag plugins remove <name>` deletes the tables, see below.

### Turn a plugin off, or remove it

```yaml
plugins:
  - path: ./rag-plugins/unused-code.mjs
    enabled: false                  # default true
```

| Command | Module | Its tables |
|---|---|---|
| `contract-rag plugins` | lists plugins with their tools, disabled ones as `off` | lists them with row counts |
| `contract-rag plugins disable <name>` / `enable <name>` | not loaded: agents no longer see its tools | kept |
| `contract-rag plugins remove <name> --yes` | taken out of the YAML file; the module file stays | **deleted** |

`<name>` is the plugin's name, its path or its file name. Without `--yes`, `remove` only shows what it would delete. Deleting the entry from the YAML by hand does not touch the database, because another config may share it; `contract-rag plugins` still lists such tables and `remove <name>` deletes them. Restart the MCP server after each change. `checks` and `databases` are on when they have entries.

### `unused-code`

`find_dead_code` counts importing files, so it misses an unused export in a file that is imported for something else. This plugin searches for the exported *name* in all source files. `unused_code` lists the result and changes nothing; `unused_code_report` also stores it and writes a Markdown checklist with the date each finding was first seen and the new and resolved counts per run.

Tests outside a service root are not searched unless you list them in `searchDirs`; without them, code that only tests use is reported as unused. A name that also appears elsewhere for another reason counts as used, so the list is not complete. For TypeScript alone, [knip](https://knip.dev) resolves real references and is more exact; run it as a check.

## Background analysis

Linters and analyzers need no plugin. A check keeps running after `run_check` answers `running`, and `check_results` returns the outcome later:

```yaml
checks:
  commands:
    - name: unused
      command: npx knip
      description: unused files, exports and dependencies
      cwd: ./frontend
      failurePattern: '^Unused '
    - name: security
      command: [semgrep, scan, --error, --quiet]
      description: static security analysis
      timeoutMs: 1800000
```

Run `contract-rag check` from cron, a git hook or CI to have results ready before an agent asks. The tools must be installed.

## Trust

Plugins and check commands run with your rights, and the paths come from the `contract-rag.yaml` in the working directory. Read that file before starting the server in a repository you did not write. `install-hooks --allow-tools` allows only the built-in read-only tools, so `run_check`, `db_query` and plugin tools still ask first. The HTTP transport has no authentication: with checks or databases configured, keep it on loopback.
