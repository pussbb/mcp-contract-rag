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
contract-rag new-plugin ./rag-plugins/mine.mjs
```

writes a working example ([`templates/plugin/example.mjs`](../templates/plugin/example.mjs)). Register it:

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
| `services`, `baseDir`, `options` | indexed services with absolute roots, the folder of the YAML file, your settings |
| `log(message)` | writes to stderr. Never use `console.log`: stdout carries the protocol |
| `readOnly` | set it only when the tool changes nothing; clients may then run it without asking |
| `needsIndex` | sync the index before each call |
| `instructions`, `close()` (on the plugin) | an extra line for the server instructions; cleanup at shutdown |

The types are in [`src/plugins/types.ts`](../src/plugins/types.ts). Tool names are snake_case and must not clash with another tool. A plugin that fails to load is logged and skipped; the server still starts.

## Trust

Plugins and check commands run with your rights, and the paths come from the `contract-rag.yaml` in the working directory. Read that file before starting the server in a repository you did not write. `install-hooks --allow-tools` allows only the built-in read-only tools, so `run_check`, `db_query` and plugin tools still ask first. The HTTP transport has no authentication: with checks or databases configured, keep it on loopback.
