import type pg from 'pg';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { config } from '../config.js';
import { version } from '../version.js';
import { logError } from '../log.js';
import { syncAll } from '../parser/indexer.js';
import { registerResources } from './resources.js';
import { createSyncGate } from './sync-gate.js';
import { registerTools } from './tools.js';

// Sent to every client on connect, so agents learn this without the project skill installed.
const INSTRUCTIONS = [
  'If these tools are deferred (no schema loaded), load them first with ToolSearch `select:mcp__contract-rag__<tool>,...`: calling one without its schema fails argument validation. Call list_services for valid `service` names; path-taking tools need both `service` and `path`.',
  'Database index of the exported contracts (signatures, JSDoc descriptions, file-level import graph, per-field usage) and the documentation of the configured codebases. Lookups take milliseconds and return only what you asked for: make these tools your FIRST step, before grep/rg/find/ls/Glob/cat, for every question below, and fall back to grep only when they have no answer.',
  '- what exists / is there a helper for X (by meaning, before writing new code): match_internal_utilities; add `type` to filter by kind (hook, interface, ...)',
  '- where is symbol X defined, with its signature and first importers: find_symbol (exact name)',
  '- a file by part of its name, or a folder listing: find_file; what a file exports: list_file_exports',
  '- who imports a file / what it imports: get_imports; which fields callers read off an export, or which files read field X (e.g. `logout` off `useAuth()`): get_field_usage',
  '- a translation key or UI text (e.g. `impersonation.banner`, "Back to my account"): find_text gives the text in every language and the source lines that use the key (instead of grepping locale JSON files)',
  '- a GraphQL field, type, enum value or variable (`resultingMarketId`, `Market.title`): find_graphql gives the schema definition and every operation (file:line) that selects it, instead of grepping .graphql files and gql templates',
  '- an HTTP endpoint (FastAPI): its full path, parameters, request/response models and handler file:line, by route, handler, text or parameter name: find_endpoint (instead of grepping route decorators or /openapi.json)',
  '- layout and valid `service` names: list_services; what the docs / READMEs say about X, or which documents mention it: search_documents (instead of grepping docs/ or *.md); unused exports: find_dead_code',
  'It holds contracts, not source or line-level call sites: Read the file once you have its path; grep only for calls of standalone functions, line numbers and non-indexed files. The index can trail the repo until the next sync.',
].join('\n');

// One gate per process, shared by every session of the HTTP transport.
let gate: (() => Promise<void>) | undefined;

/** Makes every tool call wait for a (throttled) index sync first. */
function syncBeforeTools(server: McpServer, pool: pg.Pool): void {
  gate ??= createSyncGate(async () => void (await syncAll({ pool })), () => config.sync.minIntervalMs);
  const ensureFresh = gate;
  const register = server.registerTool.bind(server) as (name: string, cfg: unknown, cb: (...a: unknown[]) => unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, cfg: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, cfg, async (...args: unknown[]) => {
      await ensureFresh();
      return cb(...args);
    });
}

/** Logs any error a tool handler throws (the client only sees a generic message), then rethrows it. */
function logToolErrors(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, cfg: unknown, cb: (...a: unknown[]) => unknown) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, cfg: unknown, cb: (...a: unknown[]) => unknown) =>
    register(name, cfg, async (...args: unknown[]) => {
      try {
        return await cb(...args);
      } catch (err) {
        logError(`tool ${name} failed`, err, true);
        throw err;
      }
    });
}

/** Create an MCP server with the contract-rag tools and resources registered. */
export function createMcpServer(pool: pg.Pool): McpServer {
  const server = new McpServer({ name: config.server.name, version }, { instructions: INSTRUCTIONS });
  logToolErrors(server);
  if (config.sync.onToolCall) syncBeforeTools(server, pool);
  registerTools(server, pool);
  registerResources(server, pool);
  return server;
}
