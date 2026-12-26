import type { z } from 'zod';
import type { PluginStore, ReadOnlyResult } from '../db/index.js';
import type { LlmRequest } from '../llm/index.js';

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
  /** Reads one of the `databases` from contract-rag.yaml by name: one read-only statement, at most 1000 rows. */
  queryDatabase(name: string, sql: string, params?: unknown[]): Promise<ReadOnlyResult>;
  /** Reads and writes the plugin's own tables, created by its `migrations`. Use it inside `run`, not while loading. */
  store: PluginStore;
  /**
   * Asks the model configured under `llm` to process `input`; the answer matches `schema`.
   * Throws when the model is down or its answer does not fit, so decide what the tool returns then.
   */
  llm<S extends z.ZodObject>(request: LlmRequest<S>): Promise<z.output<S>>;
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
  /**
   * SQL that creates and changes the plugin's own tables, for `store`. Each entry runs once, in order, in a PostgreSQL
   * schema of the plugin. Never edit or remove an entry that has been used: append a new one.
   */
  migrations?: string[];
  /** One or two lines added to the server instructions. */
  instructions?: string;
  /** Called when the server stops. */
  close?(): void | Promise<void>;
}

export type PluginFactory = (api: PluginApi) => Plugin | Promise<Plugin>;
