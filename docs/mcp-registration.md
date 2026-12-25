# MCP Server Registration

This guide shows how to register the contract-rag MCP server with Claude Code using either stdio or HTTP transport.

## Quick setup

`npx mcp-contract-rag init` in the project does everything below. It installs the package as a dev dependency and adds this entry to `.mcp.json`, which has no absolute paths and can be committed:

```json
{
  "mcpServers": {
    "contract-rag": { "command": "npx", "args": ["--no-install", "contract-rag", "serve"] }
  }
}
```

`--no-install` makes a missing package an error; without it, npx would download any package named `contract-rag`. An existing entry that `init` did not write is kept. Options: `--no-install` (do not add the dependency), `--no-mcp`, `--no-hooks`, `--no-skill`, `--shared` (hooks in the committed `settings.json`), `--allow-tools`.

The options below are for a checkout of this repository or a custom setup.

## Option 1: stdio transport (default)

The stdio transport is the simplest and most common for local development. The server is spawned as a subprocess and communicates over stdin/stdout.

### Example `.mcp.json` entry

```json
{
  "mcpServers": {
    "contract-rag": {
      "command": "node",
      "args": ["/path/to/mcp-contract-rag/dist/cli.js", "serve"],
      "cwd": "/path/to/your-project"
    }
  }
}
```

Or, if you have contract-rag installed globally or in your project's `node_modules`:

```json
{
  "mcpServers": {
    "contract-rag": {
      "command": "npx",
      "args": [
        "-y",
        "tsx",
        "/path/to/mcp-contract-rag/src/cli.ts",
        "serve"
      ],
      "cwd": "/path/to/your-project"
    }
  }
}
```

### Registration command

Claude Code can generate this for you:

```bash
cd /path/to/your-project
/path/to/mcp-contract-rag/node_modules/.bin/tsx /path/to/mcp-contract-rag/src/cli.ts install-hooks
```

The `install-hooks` command prints the MCP registration command. Run it once per project:

```bash
claude mcp add contract-rag -- node /path/to/mcp-contract-rag/dist/cli.js serve
```

## Option 2: HTTP transport

HTTP transport is useful when:
- You want a single server instance shared across multiple projects
- You're running in a containerized environment
- You need better separation between the server and client

### 1. Start the server

Configure `contract-rag.yaml` to use HTTP transport:

```yaml
server:
  name: contract-rag
  transport: http
  port: 4000
```

Then start the server:

```bash
# From the contract-rag directory
yarn start
```

The server will listen on `http://localhost:4000/mcp` (or your configured port).

### 2. Example `.mcp.json` entry

```json
{
  "mcpServers": {
    "contract-rag": {
      "type": "http",
      "url": "http://localhost:4000/mcp"
    }
  }
}
```

### 3. Registration command

```bash
claude mcp add --transport http contract-rag http://localhost:4000/mcp
```

## Option 3: editors that speak ACP

The Agent Client Protocol (ACP) connects editors such as Zed or JetBrains IDEs to coding agents. contract-rag needs nothing special for it: the editor passes its MCP servers to the agent when it opens a session, and the agent connects to them as usual. Add contract-rag to the MCP servers of your editor or agent. In ACP terms the entry is:

```json
{
  "mcpServers": [
    { "type": "stdio", "name": "contract-rag", "command": "/absolute/path/to/node", "args": ["/path/to/mcp-contract-rag/dist/cli.js", "serve"], "env": [] },
    { "type": "http", "name": "contract-rag", "url": "http://localhost:4000/mcp", "headers": [] }
  ]
}
```

Use one of the two. The command must be an absolute path. Every ACP v1 agent supports stdio; HTTP is optional. ACP v1 examples leave `type` out for stdio, v2 (in preview) requires it. Set `CONTRACT_RAG_CONFIG` in `env` when the session does not start in the folder with `contract-rag.yaml`.

## Protocol versions

Both transports serve MCP 2026-07-28 (stateless) and older clients that send `initialize`. Nothing has to be configured.

## Configuration

The server reads configuration from `contract-rag.yaml` in the current working directory (`cwd` for stdio, or the server's working directory for HTTP). Key settings:

- `database.url`: PostgreSQL connection string
- `database.schema`: PostgreSQL schema name (default: `contract_rag`)
- `server.name`: MCP server name (default: `contract-rag`)
- `server.transport`: `stdio` or `http` (default: `stdio`)
- `server.port`: Port for HTTP transport (default: `3000`)
- `server.host`: Interface for HTTP transport (default: `127.0.0.1`; there is no authentication)
- `services[]`: List of codebases to index

See [`configuration.md`](./configuration.md) for all options.

## Database setup

The server requires PostgreSQL. Start it with:

```bash
# From the contract-rag directory
yarn db:up
```

This starts a Docker Compose Postgres instance. The default connection string is:

```
postgres://postgres:postgres@localhost:45432/contract_rag
```

You can override this in `contract-rag.yaml`:

```yaml
database:
  url: ${DATABASE_URL:-postgres://postgres:postgres@localhost:45432/contract_rag}
```

## Initial index

After registration, run the initial index:

```bash
# From your project directory
cd /path/to/your-project
/path/to/mcp-contract-rag/node_modules/.bin/tsx /path/to/mcp-contract-rag/src/cli.ts index
```

After that the server syncs the index itself before each tool call.

## Hooks integration

The `install-hooks` command also adds Claude Code hooks to your project:

- `UserPromptSubmit`: Automatically injects matching contracts into prompts
- `PreToolUse`: Points Grep and Glob at the index when the pattern is an indexed name
- `SessionStart`: Syncs the index and lists the services
- `PostToolUse`: Records tool usage

These hooks are written to `.claude/settings.local.json` (or the committed `.claude/settings.json` with `--shared`). See [`hooks.md`](./hooks.md) for details.

## Troubleshooting

### Server not starting

- Check that Postgres is running: `yarn db:up`
- Verify the database URL in `contract-rag.yaml`
- Check the server logs (stderr for stdio, console output for HTTP)

### Tools not appearing in Claude Code

- Verify the `.mcp.json` entry is correct
- Check that the server is running (for HTTP transport)
- Look for errors in Claude Code's MCP server logs

### Index out of date

- Run `contract-rag index` manually
- Check that `sync.onToolCall` is not `false`: the server syncs before each tool call

### Hook not injecting context

- Check that hooks are installed in `.claude/settings.local.json`
- Verify `hooks.context.enabled` is true in `contract-rag.yaml`
- Adjust `hooks.context.minRelevance` if matches are too strict
