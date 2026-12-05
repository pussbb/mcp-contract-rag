import type pg from 'pg';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { config } from '../config.js';
import { registerResources } from './resources.js';
import { registerTools } from './tools.js';

// Sent to every client on connect, so agents learn this without the project skill installed.
const INSTRUCTIONS = [
  'Database index of the exported contracts (signatures, JSDoc descriptions, file-level import graph) of the configured codebases. Lookups take milliseconds: use these tools BEFORE grep/rg/find/ls/Glob for the questions below.',
  '- what exists / is there a helper for X (by meaning, before writing new code): match_internal_utilities; add `type` to filter by kind (hook, interface, ...)',
  '- where is symbol X defined, with its signature and first importers: find_symbol (exact name)',
  '- a file by part of its name, or a folder listing: find_file; what a file exports: list_file_exports',
  '- who imports a file / what it imports: get_imports; which fields callers read off an export: get_field_usage',
  '- layout and valid `service` names: list_services; docs and READMEs: search_documents; unused exports: find_dead_code',
  'It holds contracts, not source or call sites: Read the file once you have its path; grep only for call sites and non-indexed files. The index can trail the repo until the next sync.',
].join('\n');

/** Create an MCP server with the contract-rag tools and resources registered. */
export function createMcpServer(pool: pg.Pool): McpServer {
  const server = new McpServer({ name: config.server.name, version: '0.1.0' }, { instructions: INSTRUCTIONS });
  registerTools(server, pool);
  registerResources(server, pool);
  return server;
}
