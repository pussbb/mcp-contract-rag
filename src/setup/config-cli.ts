import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse, parseDocument, stringify } from 'yaml';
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

/** Adds a module to `plugins` in the shared config file, keeping its comments. Does nothing when it is listed already. */
export function registerPlugin(mainFile: string, pluginFile: string): void {
  const before = readFileSync(mainFile, 'utf8');
  const baseDir = path.dirname(mainFile);
  const relative = path.relative(baseDir, pluginFile).replaceAll('\\', '/');
  const doc = parseDocument(before);
  const listed = (doc.toJS() as { plugins?: { path?: string }[] | null } | null)?.plugins;
  if (listed?.some((p) => p?.path && path.resolve(baseDir, p.path) === path.resolve(pluginFile))) return;
  const entry = doc.createNode({ path: relative.startsWith('.') ? relative : `./${relative}` });
  if (listed?.length) doc.addIn(['plugins'], entry);
  else doc.setIn(['plugins'], doc.createNode([entry]));
  writeFileSync(mainFile, doc.toString({ lineWidth: 0 }));
  try {
    loadConfig(mainFile);
  } catch (err) {
    writeFileSync(mainFile, before);
    throw err;
  }
}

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
