---
name: contract-rag
description: Use BEFORE Grep, Glob, find or ls to locate a symbol, file, importer or existing helper in the indexed services. Answers "where is X defined", "who uses/imports X", "what does this file export", "is there already a helper for Y", "which hooks/types exist" from a database index in one fast call. Holds signatures and the file-level import graph, not source or call sites.
---

# contract-rag

The `contract-rag` MCP server indexes the exported interfaces of this codebase. Its tools are deferred: load them first with `ToolSearch` query `select:mcp__contract-rag__list_services,mcp__contract-rag__find_file,mcp__contract-rag__find_symbol,mcp__contract-rag__get_imports,mcp__contract-rag__get_field_usage,mcp__contract-rag__list_file_exports,mcp__contract-rag__match_internal_utilities,mcp__contract-rag__search_documents,mcp__contract-rag__find_dead_code`.

## Indexed services

`service` is the **index name**, not the repo folder name. Valid values here:

{{SERVICES}}

`path` is relative to the service root, exactly as the index returns it: copy it from a previous result. An unknown service returns an error listing the valid names.

## Which tool

| Question | Tool |
|---|---|
| Is there already a helper for X? (before writing new code) | `match_internal_utilities` (plain words; add `type` for hooks/interfaces/enums) |
| Where is a symbol defined, what is its signature, who imports it? | `find_symbol` (exact name; includes `usedBy` and first `importers`) |
| Is there a file called roughly X? What is in this folder? | `find_file` (`query`, or `service` + `prefix`) |
| What does this file export? | `list_file_exports` |
| Who imports this file? What does it import? | `get_imports` (`direction`: `importers` or `dependencies`) |
| Which fields of an export do callers read? | `get_field_usage` (path from `find_symbol`) |
| Services, docs, unused exports | `list_services`, `search_documents`, `find_dead_code` |

## Limits: when to use grep instead

- The import graph is **file-level**: it does not say which export an importer uses, nor where it is called. For "every call of `logout()`" use grep.
- Only indexed files appear: config, assets and files outside the configured roots need Glob or grep.
- Results with `"truncated": true` hit the row cap: narrow the query.
- The index can trail the repo by a few files until the next sync (it syncs before each tool call). If a count looks low, cross-check with grep.
- The tools return contracts, never bodies: Read the file once you know its path.
