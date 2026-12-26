import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse, parseDocument, stringify, type Document } from 'yaml';
import { config, CONFIG_FILE, loadConfig, localConfigFile } from '../config.js';
import { ensureIgnored } from './files.js';

const SECRET_KEY = /(key|token|secret|password)$/i;

/** Hides API keys and the passwords in connection strings. */
export function redact(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return SECRET_KEY.test(key) && value ? '***' : value.replace(/(:\/\/[^:/?#@\s]*):[^/?#\s]*@/g, '$1:***@');
  if (value instanceof RegExp) return value.source;
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  return value;
}

const lookup = (value: unknown, keys: string[]): unknown => keys.reduce<unknown>((v, k) => (v as Record<string, unknown> | null | undefined)?.[k], value);

/** Sets one key in a YAML file, keeping its comments. The file is left as it was when the result is not a valid config. */
export function setConfigValue(mainFile: string, key: string, value: string, shared = false): string {
  const file = shared ? mainFile : localConfigFile(mainFile);
  const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const keys = key.split('.');
  const doc = parseDocument(before ?? '');
  doc.setIn(keys, parse(value));
  writeFileSync(file, doc.toString());
  try {
    if (lookup(loadConfig(mainFile), keys) === undefined) throw new Error(`Unknown key: ${key} (see docs/configuration.md)`);
  } catch (err) {
    if (before === null) rmSync(file);
    else writeFileSync(file, before);
    throw err;
  }
  if (!shared) ensureIgnored(path.dirname(file), path.basename(file));
  return file;
}

type PluginEntry = { path?: string } | null;

/**
 * Changes the `plugins` list in the file that defines it: the personal file when it has one, because that replaces
 * the shared list, else the shared file. Keeps comments; the file is left as it was when the result is not valid.
 */
function editPlugins(mainFile: string, edit: (doc: Document, listed: PluginEntry[]) => void): string {
  const listIn = (file: string) => (existsSync(file) ? (parse(readFileSync(file, 'utf8')) as { plugins?: PluginEntry[] | null } | null)?.plugins : undefined);
  const local = localConfigFile(mainFile);
  const file = listIn(local) ? local : mainFile;
  const before = readFileSync(file, 'utf8');
  const doc = parseDocument(before);
  edit(doc, listIn(file) ?? []);
  writeFileSync(file, doc.toString({ lineWidth: 0 }));
  try {
    loadConfig(mainFile);
  } catch (err) {
    writeFileSync(file, before);
    throw err;
  }
  return file;
}

/** Adds a module to `plugins`, unless it is listed already. Returns the changed file. */
export function registerPlugin(mainFile: string, pluginFile: string): string {
  const baseDir = path.dirname(mainFile);
  const relative = path.relative(baseDir, pluginFile).replaceAll('\\', '/');
  return editPlugins(mainFile, (doc, listed) => {
    if (listed.some((p) => p?.path && path.resolve(baseDir, p.path) === path.resolve(pluginFile))) return;
    const entry = doc.createNode({ path: relative.startsWith('.') ? relative : `./${relative}` });
    if (listed.length) doc.addIn(['plugins'], entry);
    else doc.setIn(['plugins'], doc.createNode([entry]));
  });
}

/** Turns the plugin at `index` of the list on or off. */
export const setPluginEnabled = (mainFile: string, index: number, enabled: boolean): string =>
  editPlugins(mainFile, (doc) => (enabled ? void doc.deleteIn(['plugins', index, 'enabled']) : doc.setIn(['plugins', index, 'enabled'], false)));

/** Takes the plugin at `index` out of the list. */
export const unregisterPlugin = (mainFile: string, index: number): string => editPlugins(mainFile, (doc) => void doc.deleteIn(['plugins', index]));

const USAGE = `contract-rag config                             show the settings in effect and the files they come from
contract-rag config get <key>                   show one setting, e.g. database.schema
contract-rag config set <key> <value> [--shared]
                                                set it for you only (contract-rag.local.yaml), or for everyone with --shared`;

export function runConfigCli(args: string[]): void {
  const shared = args.includes('--shared');
  const [action, key, value] = args.filter((a) => a !== '--shared');
  const mainFile = config.file ?? path.resolve(CONFIG_FILE);
  if (!action) {
    const { file: _file, baseDir: _baseDir, ignoreFiles: _ignoreFiles, ...settings } = config;
    const files = [mainFile, localConfigFile(mainFile)].filter((f) => existsSync(f));
    console.log(`# ${files.length ? `from ${files.join(' + ')}` : 'defaults: no config file found'}\n${stringify(redact(settings))}`);
  } else if (action === 'get' && key) {
    const keys = key.split('.');
    const found = lookup(config, keys);
    if (found === undefined) {
      console.error(`${key} is not set`);
      process.exitCode = 1;
    } else console.log(stringify(redact(found, keys.at(-1))).trimEnd());
  } else if (action === 'set' && key && value !== undefined) {
    try {
      console.log(`Set ${key} in ${setConfigValue(mainFile, key, value, shared)}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
}
