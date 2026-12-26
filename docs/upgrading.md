# Upgrading from 0.3.0

What the unreleased version adds and what it changes for an existing setup. The short list is in [`CHANGELOG.md`](../CHANGELOG.md).

## Steps

1. Update, and run `yarn build` if you work from a checkout.
2. Restart the MCP server. It upgrades the index from schema version 13 to 14 by itself and rebuilds the full-text search column once. The next sync reads all Python files once more, for the Flask and Django endpoints, and scans TypeScript files for Pothos schemas; nothing else has to be indexed again.
3. Update every checkout and installation that uses the same database and schema. An older one still works, but drops generated descriptions from the files it indexes again.

No setting has to change. New sections (`llm`, `enrich`, `plugins[].enabled`) have defaults.

## What is new

| Feature | Start with | Docs |
|---|---|---|
| Plugins can ask a model: `llm()` | `new-plugin <file> summarize-errors` | [`plugins.md`](./plugins.md) |
| Plugins can read your configured databases: `queryDatabase()` | | [`plugins.md`](./plugins.md) |
| Plugins can keep their own tables: `migrations`, `store` | the `decisions` example | [`plugins.md`](./plugins.md) |
| Unused exports, also in imported files, with history | `new-plugin <file> unused-code` | [`plugins.md`](./plugins.md) |
| Turn plugins off, remove them with their tables | `contract-rag plugins disable` or `remove` | [`plugins.md`](./plugins.md) |
| Descriptions for undocumented exports | `contract-rag enrich --dry-run` | [`enrich.md`](./enrich.md) |
| Search the models of a provider | `contract-rag models [text]` | [`models.md`](./models.md) |
| `find_graphql` leads to Pothos resolvers | | [`architecture.md`](./architecture.md) |
| `find_endpoint` for Flask and Django | | [`architecture.md`](./architecture.md) |
| Models without JSON schema output work | | [`models.md`](./models.md) |

## What behaves differently

- **`new-plugin` edits your config.** It adds the module to `plugins`; before, you did that by hand.
- **Triage with `provider: anthropic` works again.** It sent `temperature: 0`, which current Claude models reject, so every search fell back to the unfiltered rows. Now none is sent unless you set `triage.temperature`. If you had set it to a number, remove it. Searches then really call the API, which costs money.
- **Results can have a `generatedDescription`**, only after you ran `enrich`.
- **Deleting a plugin from the YAML does not delete its tables.** Use `contract-rag plugins remove <name> --yes`.

## Plugins written for 0.3.0

They keep working: the API only got new fields. In a plugin that calls a model itself, `llm()` can replace that code and brings the shared settings, the timeout and the checked answer.
