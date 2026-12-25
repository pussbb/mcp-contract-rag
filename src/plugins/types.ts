import type { z } from 'zod';
import type { ReadOnlyResult } from '../db/index.js';

/** What a plugin factory receives. Plugins need no imports of their own: `z` is the server's zod. */
export interface PluginApi {
  z: typeof z;
  /** The plugin's `options` from contract-rag.yaml. */
  options: Record<string, unknown>;
  /** Directory of contract-rag.yaml (or the working directory), to resolve relative paths. */
  baseDir: string;
  /** Indexed services: name and absolute root. */
  services: { name: string; root: string }[];
  /** Reads the contract-rag index (tables in database/schema.sql): one read-only statement, capped rows. */
  query(sql: string, params?: unknown[]): Promise<ReadOnlyResult>;
  /** Logs to stderr; stdout carries the MCP protocol. */
  log(message: string): void;
}

export interface PluginTool {
  /** snake_case, unique across all tools. */
  name: string;
  title?: string;
  /** Tells the agent when to use the tool. */
  description: string;
  /** Argument schema, `z.object({...})`; leave out for a tool without arguments. */
  inputSchema?: z.ZodObject;
  /** Set true only when the tool changes nothing: clients may then run it without asking. Default false. */
  readOnly?: boolean;
  /** Sync the index before each call. Default false. */
  needsIndex?: boolean;
  /** Returns any JSON value; throw to report an error to the agent. */
  run(args: any, ctx: { signal?: AbortSignal }): unknown;
}

export interface Plugin {
  name: string;
  tools: PluginTool[];
  /** One or two lines added to the server instructions. */
  instructions?: string;
  /** Called when the server stops. */
  close?(): void | Promise<void>;
}

export type PluginFactory = (api: PluginApi) => Plugin | Promise<Plugin>;
