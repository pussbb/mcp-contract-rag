# Checks, databases and plugins

Three ways to give agents more than the code index. All are off until you add them to `contract-rag.yaml`, and all SQL behind them lives in `src/db/`.

| You want | Use | Tools |
|---|---|---|
| Agents run your tests or lint and look up the last result | `checks:` | `run_check`, `check_results` |
| Agents read table layouts and rows of your own PostgreSQL databases | `databases:` | `db_schema`, `db_query` |
| Anything else | `plugins:` with a small JavaScript module | your own |

Contents: [Checks](#checks) · [Databases](#databases) · [Your own plugin](#your-own-plugin) · [Example: a plugin with its own table](#example-a-plugin-with-its-own-table) · [Life of a plugin](#life-of-a-plugin) · [`llm()`](#llm-let-a-model-process-data) · [`migrations` and `store`](#migrations-and-store-keep-data) · [Turn off or remove](#turn-a-plugin-off-or-remove-it) · [Templates](#templates-in-detail) · [Background analysis](#background-analysis) · [Limits](#limits) · [Problems](#problems) · [Trust](#trust)

Related: [`models.md`](./models.md) (which model `llm()` uses), [`enrich.md`](./enrich.md) (generated descriptions), [`upgrading.md`](./upgrading.md) (what changed).

### When a plugin is worth it

Write one when the agent would otherwise read a lot to learn a little, or cannot get at the data at all: errors grouped by cause, unused code with history, coverage of a file, owners of a folder. Every tool adds its name and description to what the agent has to choose from, so do not write one for:

- running a command: use `checks`
- a fixed query on your own database: use `databases[].queries`
- web search or shell output: coding agents already have tools for that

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

### Example: a plugin with its own table

This plugin lets agents store why a file is the way it is, and find it again in a later session. Save it as `rag-plugins/decisions.mjs`:

<!-- example: decisions.mjs -->
```js
export default ({ z, query, store }) => ({
  name: 'decisions',
  instructions: '- why a file is the way it is: decisions_for; after a design decision: record_decision',
  migrations: [
    `CREATE TABLE decisions (
       id         INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       service    TEXT NOT NULL,
       path       TEXT NOT NULL,
       decision   TEXT NOT NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    'CREATE INDEX decisions_path_idx ON decisions (service, path)',
  ],
  tools: [
    {
      name: 'record_decision',
      description: 'Stores a design decision about one indexed file and its reason. Use after choosing between alternatives.',
      inputSchema: z.object({
        service: z.string(),
        path: z.string().describe('As returned by find_file'),
        decision: z.string().min(10).max(1000),
      }),
      needsIndex: true, // a file that was just created is known too
      async run({ service, path, decision }) {
        // `query` reads the index. The plugin's own tables are not visible here.
        const { rows } = await query('SELECT 1 FROM codebase_files WHERE service_name = $1 AND file_path = $2', [service, path]);
        if (!rows.length) throw new Error(`${service} has no file ${path}: use find_file to get the path`);
        // `store` reads and writes the plugin's own tables. The index is not visible here.
        const [saved] = await store.query('INSERT INTO decisions (service, path, decision) VALUES ($1, $2, $3) RETURNING id', [service, path, decision]);
        return saved;
      },
    },
    {
      name: 'decisions_for',
      description: 'Earlier design decisions about a file or folder, newest first. Use before changing its structure.',
      inputSchema: z.object({ service: z.string(), path: z.string().describe('File, or start of the path') }),
      readOnly: true,
      run: ({ service, path }) => store.query(
        `SELECT path, decision, created_at::date::text AS date FROM decisions
          WHERE service = $1 AND starts_with(path, $2) ORDER BY id DESC LIMIT 20`,
        [service, path],
      ),
    },
  ],
});
```

Register it, check that it loads, then restart the MCP server:

```yaml
plugins:
  - path: ./rag-plugins/decisions.mjs
```

```
$ contract-rag plugins
ok      decisions
          record_decision: Stores a design decision about one indexed file and its reason. ...
          decisions_for (read-only): Earlier design decisions about a file or folder, newest first. ...
```

What the example shows:

- The **description** makes the agent pick the tool. Say what it returns and when to use it.
- An **error message** goes to the agent. Say what to do next.
- `record_decision` writes, so it has no `readOnly` and the client may ask first.
- The table appears on the first call that uses `store`, not at startup.

### Life of a plugin

1. **Load.** At startup the server imports each enabled module, in the order of the YAML file and after `checks` and `databases`, calls its factory once and validates the result. A plugin that throws or returns something invalid is logged to stderr and skipped. Return quickly: the server waits for the factory. `store` and tables are not available yet.
2. **Announce.** Its tools are listed next to the built-in ones, and its `instructions` line is added to the server instructions. A client may cache the tool list for 5 minutes.
3. **Call.** Arguments are checked against `inputSchema` first, and defaults filled in. With `needsIndex` the index is synced before `run`, at most once per `sync.minIntervalMs`. The result is sent as compact JSON without `null` fields. A thrown error is logged and reported to the agent.
4. **Stop.** `close()` runs when the server stops. The process ends after 5 seconds at the latest.

`contract-rag plugins` and its `enable`, `disable` and `remove` also import the modules, disabled ones included for the last three, because a plugin's name is only known to its module. So do no work at import or in the factory that has side effects.

To run a tool without an agent, use the MCP Inspector: `npx @modelcontextprotocol/inspector npx contract-rag serve`.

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
- Append new migrations. Editing or removing one that was applied is an error, so an older version of a plugin does not run on newer tables.
- The plugin's `name` decides the schema. Renaming a plugin starts with empty tables; the old ones stay until you `remove` the old name.
- `index --reset` and `--reset-all` do not touch plugin tables.
- Each `store.query` runs one transaction and is stopped after 30 seconds. To change several tables together, use one statement with `WITH`, as `unused-code` does.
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

If `contract-rag.local.yaml` has a `plugins` list, that list replaces the shared one, and these commands change it there. So one person can turn a plugin off without affecting the team.

### Templates in detail

**`example`**: one read-only query on the index. `options.limit` (10) sets the number of rows.

**`summarize-errors`** reads errors, replaces times, ids and numbers so that repeats become one pattern, lets the model sort at most 100 patterns by cause, and counts in code.

| Option | Default | Meaning |
|---|---|---|
| `file` | | log file, relative to the YAML file. Set this, or `database` and `sql` |
| `database`, `sql` | | one of your `databases`, and a query that returns a `message` column |
| `pattern` | error, exception, fatal, critical, panic | regular expression for the lines of `file` that count as errors |
| `maxBytes` | `2000000` | how much of the end of `file` is read |

Without a usable model it returns `grouped: false` with the 20 most frequent messages. The messages go to the `llm` model: keep that local if they are private.

**`unused-code`** finds what `find_dead_code` misses. That tool counts importing files, so an unused export in a file that is imported for something else is not listed. This plugin searches for the exported *name* in all source files. `unused_code` lists the result and changes nothing; `unused_code_report` also stores it and writes a Markdown checklist with the date each finding was first seen, and the new and resolved counts per run.

| Option | Default | Meaning |
|---|---|---|
| `report` | `./unused-code.md` | the file to write, overwritten on each run. It lists code: keep it out of a public repository |
| `searchDirs` | `[]` | more folders whose code may use the exports: tests, scripts and migrations outside the service roots |
| `ignore` | `[]` | regular expressions on path and name that are never reported |

| Group | Meaning | What to do |
|---|---|---|
| `unused` | the name appears nowhere else | candidate for deletion |
| `testsOnly` | only tests use it | check before deleting. A database model may still describe a table with data; deleting it can make a migration tool drop that table |
| `internal` | only its own file uses it (JavaScript and TypeScript) | remove `export` |

- Set `searchDirs` first: without your tests, code that only tests use is reported as `unused`.
- It compares names, not references. A name that also appears elsewhere for another reason counts as used, so the list is not complete. Code reached by a computed name (`getattr`, reflection) can be listed wrongly.
- `exportsNotChecked` counts exports whose file was not found in the search.
- Generated files, entry points of a framework that it does not know and public APIs belong in `ignore`.
- For TypeScript alone, [knip](https://knip.dev) resolves real references and is more exact; run it as a check.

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

## Limits

| What | Limit |
|---|---|
| `query`, `queryDatabase` | one read-only statement, 1000 rows, 10 s (`queryDatabase`: `timeoutMs` of that database) |
| `store.query` | 30 s per call |
| `llm()` | `llm.maxInputChars` (60000), `llm.timeoutMs` (50 s), `llm.maxOutputTokens` (8192, Anthropic only) |
| Tool name | snake_case, 2 to 64 characters, unique among all tools |
| Name of a plugin with tables | letters, digits, `-` and `_`; with `<database.schema>_plugin_` in front at most 63 characters. `a-b` and `a_b` are the same schema |
| Tool call | no limit in contract-rag, but many clients give up after about 60 s |

A plugin runs inside the server process. Heavy computation in `run` blocks other tool calls: start a child process or use a check for that.

## Problems

| You see | Cause and fix |
|---|---|
| The agent does not know the tool | restart the MCP server; check that `contract-rag plugins` lists it as `ok`, not `off` |
| `the module must default-export a function` | use `export default (api) => ({ ... })` in an `.mjs` file |
| `tool name "x" is already in use` | another plugin or a built-in tool has it; rename yours |
| `inputSchema must be z.object({...}) from the z passed to the factory` | use the `z` argument, not your own zod |
| The connection breaks when a tool runs | something writes to stdout: use `log()` instead of `console.log` |
| `store needs migrations` | return `migrations`, and call `store` in `run`, not in the factory |
| `migration N changed after it was applied` | restore its text and append a new one. While developing: `plugins remove <name> --yes`, add the entry again and start over |
| `relation "codebase_exports" does not exist` in `store.query` | read the index with `query` |
| `llm: no usable answer from ...` | the model is down, too slow or not loaded; the log has the reason. See [`models.md`](./models.md) |
| `llm: the input has N characters` | send less, or raise `llm.maxInputChars` if the model's context allows it |

## Trust

The separate schema of `store` prevents accidents, it is not a sandbox: a plugin can name other schemas, read files and use the network.

Plugins and check commands run with your rights, and the paths come from the `contract-rag.yaml` in the working directory. Read that file before starting the server in a repository you did not write. `install-hooks --allow-tools` allows only the built-in read-only tools, so `run_check`, `db_query` and plugin tools still ask first. The HTTP transport has no authentication: with checks or databases configured, keep it on loopback.
