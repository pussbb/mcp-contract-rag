import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';
import { config } from '../config.js';
import { deferredPluginStore, pluginSchema, readOnlyQuery, type PluginStore } from '../db/index.js';
import { askLlm } from '../llm/index.js';
import { logError } from '../log.js';
import { BUILTIN_TOOLS } from '../server/tool-names.js';
import { checksPlugin } from './checks.js';
import { databasePlugin, openDatabases, type OpenDatabases } from './database.js';
import type { Plugin, PluginApi, PluginFactory } from './types.js';

const QUERY_LIMITS = { maxRows: 1000, timeoutMs: 10_000 };
const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;

/** Throws when what a factory returned is not a usable plugin, or when a tool name is already `taken`. */
export function validatePlugin(value: unknown, taken: ReadonlySet<string>): Plugin {
  const plugin = value as Plugin | null;
  if (!plugin || typeof plugin !== 'object' || typeof plugin.name !== 'string' || !Array.isArray(plugin.tools)) {
    throw new Error('the factory must return { name, tools: [...] }');
  }
  if (plugin.migrations !== undefined) {
    if (!Array.isArray(plugin.migrations) || !plugin.migrations.every((sql) => typeof sql === 'string' && sql.trim())) throw new Error('migrations must be an array of SQL strings');
    pluginSchema(plugin.name); // throws when the name cannot be a schema
  }
  const own = new Set<string>();
  for (const tool of plugin.tools) {
    if (typeof tool?.name !== 'string' || !TOOL_NAME.test(tool.name)) throw new Error(`tool name ${JSON.stringify(tool?.name)} must be snake_case`);
    if (taken.has(tool.name) || own.has(tool.name)) throw new Error(`tool name "${tool.name}" is already in use`);
    if (typeof tool.description !== 'string' || !tool.description) throw new Error(`tool "${tool.name}" needs a description`);
    if (typeof tool.run !== 'function') throw new Error(`tool "${tool.name}" needs a run function`);
    if (tool.inputSchema && typeof tool.inputSchema.safeParse !== 'function') throw new Error(`tool "${tool.name}": inputSchema must be z.object({...}) from the z passed to the factory`);
    own.add(tool.name);
  }
  return plugin;
}

async function loadModule(file: string, api: PluginApi): Promise<unknown> {
  const mod = (await import(pathToFileURL(file).href)) as { default?: PluginFactory };
  if (typeof mod.default !== 'function') throw new Error('the module must default-export a function (api) => ({ name, tools })');
  return mod.default(api);
}

/** What one configured plugin gets to work with. */
const pluginApi = (pool: pg.Pool, entry: (typeof config.plugins)[number], open: OpenDatabases, store: PluginStore): PluginApi => ({
  z,
  options: entry.options,
  baseDir: config.baseDir,
  services: config.services.map(({ name, root }) => ({ name, root })),
  query: (sql, params = []) => readOnlyQuery(pool, sql, params, QUERY_LIMITS),
  queryDatabase: async (name, sql, params = []) => readOnlyQuery(open.poolOf(name), sql, params, { maxRows: QUERY_LIMITS.maxRows, timeoutMs: open.byName(name).timeoutMs }),
  store,
  llm: (request) => askLlm(request),
  log: (message) => console.error(`[contract-rag plugin ${entry.path}] ${message}`),
});

/**
 * Loads the built-in plugins that are configured (`checks`, `databases`), then the modules in `plugins`.
 * A plugin that fails to load is logged and left out: it never stops the server.
 */
export async function loadPlugins(pool: pg.Pool, onError: (file: string, err: unknown) => void = (file, err) => logError(`plugin ${file} not loaded`, err)): Promise<Plugin[]> {
  const plugins: Plugin[] = [];
  const taken = new Set<string>(BUILTIN_TOOLS);
  const schemas = new Set<string>();
  const add = async (label: string, create: () => unknown, attach?: (plugin: Plugin) => void) => {
    try {
      const plugin = validatePlugin(await create(), taken);
      if (plugin.migrations?.length) {
        const schema = pluginSchema(plugin.name);
        if (schemas.has(schema)) throw new Error(`another plugin already keeps its tables in ${schema}`);
        schemas.add(schema);
      }
      attach?.(plugin);
      for (const tool of plugin.tools) taken.add(tool.name);
      plugins.push(plugin);
    } catch (err) {
      onError(label, err);
    }
  };

  if (config.checks.commands.length) await add('checks', () => checksPlugin(pool));
  const open = openDatabases(); // shared with the plugins below; the databases plugin closes it
  if (config.databases.length) await add('databases', () => databasePlugin(open));
  for (const entry of config.plugins) {
    if (!entry.enabled) continue;
    const { store, attach } = deferredPluginStore(pool);
    await add(entry.path, () =>
      loadModule(path.resolve(config.baseDir, entry.path), pluginApi(pool, entry, open, store)), (plugin) => attach(plugin.name, plugin.migrations));
  }
  return plugins;
}

/** The name of each entry in `plugins`, also of disabled ones; null where the module does not load. */
export async function pluginNames(pool: pg.Pool): Promise<(string | null)[]> {
  const open = openDatabases();
  try {
    return await Promise.all(config.plugins.map(async (entry) => {
      try {
        const plugin = validatePlugin(await loadModule(path.resolve(config.baseDir, entry.path), pluginApi(pool, entry, open, deferredPluginStore(pool).store)), new Set());
        await plugin.close?.();
        return plugin.name;
      } catch {
        return null;
      }
    }));
  } finally {
    await open.close();
  }
}

/** Closes every plugin; a failing one is logged. */
export async function closePlugins(plugins: Plugin[]): Promise<void> {
  await Promise.all(plugins.map(async (p) => {
    try {
      await p.close?.();
    } catch (err) {
      logError(`plugin ${p.name} did not close cleanly`, err);
    }
  }));
}
