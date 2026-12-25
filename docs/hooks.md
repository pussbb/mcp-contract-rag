# Claude Code hooks: integrating contract-rag into a project

contract-rag is installed in a project (`npx mcp-contract-rag init`, which also adds the hooks) or used from one checkout for several projects. In a local install the hook commands start from `$CLAUDE_PROJECT_DIR`, so `--shared` settings work for the whole team; the rest of this section is about a checkout. Claude Code hooks are how it plugs into those projects' sessions without anyone remembering to call it. The hooks are not part of this repository's own workflow; `contract-rag install-hooks` adds them to the project that uses contract-rag.

```
cd /path/to/my-project
/path/to/mcp-contract-rag/node_modules/.bin/tsx /path/to/mcp-contract-rag/src/cli.ts install-hooks
claude mcp add contract-rag -- ...        # the command install-hooks prints
```

Or from this checkout: `yarn contract-rag install-hooks /path/to/my-project`. Add `--allow-tools` to also write one `permissions.allow` rule per built-in tool, so these read-only tools run without approval prompts; `run_check`, `db_query` and plugin tools still ask (opt-in; `uninstall-hooks` removes the rules again). Use `--shared` to write the committed `.claude/settings.json` instead of the untracked `.claude/settings.local.json` (the default, because the commands contain absolute paths to this checkout). `uninstall-hooks` removes only the entries it added. Both are idempotent and leave your other settings and hooks alone.

Also run `contract-rag install-skill [dir]` (or `yarn install-skill /path/to/my-project`) to write `.claude/skills/contract-rag` into the project. It comes from `templates/skill/SKILL.md`, lists the project's indexed service names, and tells agents when to use the tools instead of grep. Re-run it after changing `services` in `contract-rag.yaml`. The MCP server also sends the same guidance (use the index instead of grep/find, which tool for which question) as server `instructions` on connect (`src/server/mcp.ts`), so agents get it even in projects without the skill.

For detailed MCP server registration examples (stdio and HTTP transport), see [`mcp-registration.md`](./mcp-registration.md).

The project needs a database (`database.url`) and, optionally, its own `contract-rag.yaml` in its root. Without one, the project directory is indexed as a single service named after the folder.

## What the hooks do

| Event | Matcher | Handler | Effect |
|---|---|---|---|
| `SessionStart` | all sources | `hook session` | Syncs the index once and adds one line per service (files, exports) to the context, so agents know the valid `service` names without calling `list_services` |
| `PreToolUse` | `Grep\|Glob` | `hook nudge` | When the pattern is an exact indexed symbol (Grep) or part of an indexed file name (Glob), adds a hint naming the matches and the index tool to use. It never blocks the call; silent for regexes, content searches and unknown names. A dotted pattern such as `impersonation\\.banner` that matches a translation key gets a `find_text` hint, an identifier that is no export but a GraphQL name gets a `find_graphql` hint, and a `/path` pattern that matches an endpoint gets a `find_endpoint` hint |
| `UserPromptSubmit` | all prompts | `hook context` | Looks the prompt up in the index and adds the best matching contracts (name, kind, location, one-line signature, summary) to Claude's context **before** it starts, so it reuses existing code without having to think of calling the MCP tool. Silent when nothing matches well enough |
| `PostToolUse` | `mcp__contract-rag__.*` | `hook usage` | Records the call in `codebase_tool_usage`; `contract-rag usage` summarizes it |

### The context hook

- **Tier 1 only.** It uses the PostgreSQL keyword search and never calls the local LLM, so it adds roughly a third of a second to a prompt. The LLM triage stays in the explicit `match_internal_utilities` tool.
- **Precision over recall.** Only contracts scoring at least `hooks.context.minRelevance` (default 3: a word of the prompt appears in an entity *name*) are injected, at most `limit` (5), at most `maxChars` (1500). Filler words ("add", "fix", "function", ...) are ignored. Slash commands and very short prompts are skipped.
- **Not synced first.** It reads the index as it is; the sync happens at the next contract-rag tool call. Run `contract-rag index` (or let a tool call do it) after large changes.
- **Output.** `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` on stdout, which Claude Code adds to the prompt context.

### Sync, speed and repeats

- **The server syncs itself.** Before each tool call the MCP server brings the index up to date (size/mtime pre-check, then MD5), at most once per `sync.minIntervalMs` (5 s) and with concurrent calls sharing one run. The old `PreToolUse` sync hook is therefore no longer installed; re-running `install-hooks` removes it from a project. `contract-rag hook sync` still exists for manual use, and `sync.onToolCall: false` turns the in-server sync off.
- **Compiled build.** Through `yarn` and `tsx` every hook costs about 0.5 s; `node dist/cli.js` about 0.1 s. Run `yarn build` once (and after pulling changes), then re-run `install-hooks` / `claude mcp add`: they use `dist/` only while it is newer than every source file, and otherwise fall back to tsx and print a note.
- **Stale checks.** `node dist/cli.js` prints a warning to stderr when `dist/` is older than `src/` (run `yarn build`; `yarn install` also builds, via `prepare`). The `SessionStart` hook shows the user a notice when the project's installed skill differs from the template, so a changed template reaches projects after the next `install-skill`.
- **Watch mode.** `yarn index --watch` keeps the index current while it runs (debounced file watcher per service, relevant extensions only), for long sessions where nothing calls a tool for a while.
- **No repeats.** `nudge` and `context` remember what they showed in a session (a small file under the OS temp dir) and stay silent about the same symbol, file or contract again.

### Nudge and session hooks

- `hooks.nudge.enabled` / `limit` and `hooks.session.enabled` switch them off or cap the listed matches. Both use plain index lookups (no LLM) and stay silent on any error.
- A shown nudge is recorded as `hook:nudge` in `codebase_tool_usage`, so `yarn usage` shows hints next to the index tool calls (and total response bytes per tool). `nudge` and `context` skip the schema check because they run on every Grep or prompt; a missing schema just means nothing is indexed.
- The nudge needs an exact match, so its hint is almost always right; a vague pattern gets no hint rather than a wrong one.

### Safety

Every handler catches all errors, writes them to stderr and exits 0, so a down database or a missing extractor never blocks a prompt or a tool call. Build the C# extractor ahead of time (`yarn build:dotnet`) so the first sync is not slow.

## Settings

Hook behavior is configured in the project's `contract-rag.yaml`, see [`configuration.md`](./configuration.md) (`hooks.context.*`, `usage.*`, `sync.*`).

## Ideas not built

- A `PreToolUse` check on `Write`/`Edit` that warns when a new export duplicates an indexed one.
- Running the context hook through the local LLM triage when the extra latency is acceptable.
