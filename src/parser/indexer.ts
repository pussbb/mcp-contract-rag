import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { srcPath } from '../paths.js';
import { embedPending } from '../embeddings/index.js';
import { watchServices } from './watch.js';
import { describeError, logError } from '../log.js';
import { config, languageOf, SOURCE_EXTENSIONS, type Language, type ServiceConfig } from '../config.js';
import {
  createPool, deleteFiles, deleteService, deleteAll, ensureSchema, inSyncTransaction, loadStoredFiles, recomputePriority,
  replaceEdges, replaceExports, replaceExternalDeps, replaceFieldUsage, upsertFiles,
  type DependencyRecord, type EdgeRecord, type ExportRecord, type FieldUsageRecord, type FileRecord, type StoredFile,
  loadStoredDocs, upsertDocs, deleteDocs, type DocRecord,
  loadStoredTranslationFiles, deleteTranslationFiles, replaceTranslationFiles, replaceTranslationUsage, getUsageScanState, setUsageScanState,
  type TranslationFileRecord, type TranslationUsageRecord,
  loadStoredGraphqlFiles, replaceGraphqlFiles, replaceGraphqlRows, pruneGraphql, getGraphqlScanState, setGraphqlScanState,
  type GraphqlFileRecord, type GraphqlRowRecord,
  loadApiFacts, replaceApiFacts, replaceApiEndpoints, getApiScanState, setApiScanState,
} from '../db/index.js';
import { analyzeDotnet, packageForNamespace, resolveDotnetEdges } from './dotnet.js';
import { runExtractor } from './external.js';
import { analyzeSource, type Analysis } from './extract.js';
import { createResolver, externalPackage, type Resolver } from './resolve.js';
import { crawlDocs, extractDocs, getChangedDocPaths } from './docs.js';
import { resolveEndpoints, type ApiFacts } from './api.js';
import { findEmbeddedGraphql, GRAPHQL_EXTENSIONS, graphqlScanSignature, isGraphqlFile, isGraphqlSource, parseGraphqlText } from './graphql.js';
import { findTranslationUsages, isTranslationFile, TRANSLATION_EXTENSIONS, parseLocaleFile, usageScanSignature } from './translations.js';

const PY_EXTRACTOR = srcPath('parser', 'python', 'extract.py');

// Maps languages to their package ecosystems for dependency tracking
const ECOSYSTEM: Record<Language, string> = { typescript: 'npm', python: 'pypi', csharp: 'nuget' };

export interface SyncStats {
  service: string;
  scanned: number;
  changed: number;
  removed: number;
  skipped: number;
}

export interface SyncOptions {
  pool?: pg.Pool;
  log?: (message: string) => void;
}

// Converts platform-specific path separators to POSIX-style (forward slashes)
const toPosix = (p: string) => p.split(path.sep).join('/');

/** Walks `root`, skipping ignored directories, and returns relative posix paths accepted by `accept`. */
async function walkFiles(root: string, extraIgnoreDirs: string[], accept: (name: string) => boolean): Promise<string[]> {
  const ignored = new Set([...config.ignore.dirs, ...extraIgnoreDirs]);
  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) await walk(path.join(dir, entry.name));
      } else if (entry.isFile() && accept(entry.name)) {
        files.push(toPosix(path.relative(root, path.join(dir, entry.name))));
      }
    }
  }

  await walk(root);
  return files.sort();
}

export function crawl(root: string, extraIgnoreDirs: string[] = []): Promise<string[]> {
  return walkFiles(root, extraIgnoreDirs, (name) =>
    SOURCE_EXTENSIONS.includes(path.extname(name)) && !config.ignoreFiles.some((re) => re.test(name)));
}

/** Extracts NuGet package IDs from .csproj files in the service. */
async function readPackageReferences(root: string, extraIgnoreDirs: string[]): Promise<string[]> {
  const projects = await walkFiles(root, extraIgnoreDirs, (name) => name.endsWith('.csproj'));
  const ids = new Set<string>();
  await mapLimit(projects, IO_CONCURRENCY, async (proj) => {
    const xml = await readFile(path.join(root, proj), 'utf8');
    for (const m of xml.matchAll(/<PackageReference\s+[^>]*Include="([^"]+)"/g)) ids.add(m[1]!);
  });
  return [...ids];
}

const IO_CONCURRENCY = 64;

/** Runs `fn` over `items` with at most `limit` in flight, so large services cannot exhaust file descriptors. */
async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Logs a failure message plus the stack when there is one. */
function logFailure(log: (m: string) => void, label: string, err: unknown): void {
  log(`${label}: ${err instanceof Error ? err.message : String(err)}`);
  if (err instanceof Error && err.stack) log(err.stack);
}

const md5 = (text: string) => createHash('md5').update(text).digest('hex');
const EMPTY: Analysis = { exports: [], imports: [], fieldUsage: [] };

/** Collects file metadata (text, hash, size, mtime) for all files, using mtime precheck when enabled. */
async function collectFileMetadata(
  rels: string[],
  root: string,
  stored: Map<string, StoredFile>,
): Promise<{ texts: Map<string, string>; hashes: Map<string, string>; meta: Map<string, { size: number; mtime: number }> }> {
  const texts = new Map<string, string>();
  const hashes = new Map<string, string>();
  const meta = new Map<string, { size: number; mtime: number }>();

  await mapLimit(rels, IO_CONCURRENCY, async (rel) => {
    const abs = path.join(root, rel);
    const st = await stat(abs);
    const m = { size: st.size, mtime: Math.floor(st.mtimeMs) };
    meta.set(rel, m);
    const prev = stored.get(rel);
    // Skip reading file if size and mtime match (optimization)
    if (config.sync.mtimePrecheck && prev && prev.size === m.size && prev.mtime === m.mtime) {
      hashes.set(rel, prev.hash);
      return;
    }
    const text = await readFile(abs, 'utf8');
    texts.set(rel, text);
    hashes.set(rel, md5(text));
  });

  return { texts, hashes, meta };
}

/** TypeScript is parsed in-process; Python and C# go through one extractor process each. */
async function analyzeAll(rels: string[], textOf: (rel: string) => string, log: (m: string) => void): Promise<Map<string, Analysis>> {
  const out = new Map<string, Analysis>();
  const py: Record<string, string> = {};
  const cs: Record<string, string> = {};
  for (const rel of rels) {
    const lang = languageOf(rel);
    if (lang === 'python') py[rel] = textOf(rel);
    else if (lang === 'csharp') cs[rel] = textOf(rel);
    else {
      try {
        out.set(rel, analyzeSource(textOf(rel), rel));
      } catch (err) {
        logFailure(log, `parse failed: ${rel}`, err);
        out.set(rel, EMPTY);
      }
    }
  }
  if (Object.keys(py).length) {
    try {
      const parsed = await runExtractor(config.languages.python.command, [PY_EXTRACTOR], py);
      for (const [rel, r] of Object.entries(parsed)) {
        if (r.error) log(`parse failed: ${rel}: ${r.error}`);
        out.set(rel, r.error ? EMPTY : { exports: r.exports, imports: r.imports, fieldUsage: [], ...(r.api ? { api: r.api } : {}) });
      }
    } catch (err) {
      logFailure(log, 'python extractor failed', err);
      for (const rel of Object.keys(py)) out.set(rel, EMPTY);
    }
  }
  if (Object.keys(cs).length) {
    try {
      for (const [rel, a] of await analyzeDotnet(cs, log)) out.set(rel, a);
    } catch (err) {
      logFailure(log, 'C# extractor failed', err);
      for (const rel of Object.keys(cs)) out.set(rel, EMPTY);
    }
  }
  return out;
}

/** Builds edge and dependency records from file analyses. */
function buildEdgesAndDeps(
  edgeSources: string[],
  analyses: Map<string, Analysis>,
  resolve: Resolver,
  packages: string[],
): { edges: EdgeRecord[]; deps: DependencyRecord[] } {
  const edgeKeys = new Set<string>();
  const depKeys = new Set<string>();

  for (const rel of edgeSources) {
    const analysis = analyses.get(rel) ?? EMPTY;
    const language = languageOf(rel);
    if (!language) continue;

    for (const spec of analysis.imports) {
      if (language === 'csharp') {
        const pkg = packageForNamespace(spec, packages);
        if (pkg) depKeys.add(`${rel}\u0000${pkg}\u0000${ECOSYSTEM.csharp}`);
        continue;
      }
      const to = resolve(rel, spec);
      if (to) {
        if (to !== rel) edgeKeys.add(`${rel}\u0000${to}`);
        continue;
      }
      const pkg = externalPackage(spec, language);
      if (pkg) depKeys.add(`${rel}\u0000${pkg}\u0000${ECOSYSTEM[language]}`);
    }
  }

  const edges: EdgeRecord[] = [...edgeKeys].map((k) => {
    const [from, to] = k.split('\u0000');
    return { from: from!, to: to! };
  });

  const deps: DependencyRecord[] = [...depKeys].map((k) => {
    const [path, packageName, ecosystem] = k.split('\u0000');
    return { path: path!, packageName: packageName!, ecosystem: ecosystem! };
  });

  return { edges, deps };
}

interface FileChanges {
  removed: string[];
  added: string[];
  changed: string[];
  touched: string[];
}

/** Detects which files were added, removed, changed, or touched (same content, new mtime/size). */
function detectFileChanges(
  rels: string[],
  stored: Map<string, StoredFile>,
  hashes: Map<string, string>,
  meta: Map<string, { size: number; mtime: number }>,
): FileChanges {
  const removed = [...stored.keys()].filter((p) => !hashes.has(p));
  const added: string[] = [];
  const changed: string[] = [];
  const touched: string[] = [];
  for (const p of rels) {
    const prev = stored.get(p);
    if (!prev) added.push(p);
    if (prev?.hash !== hashes.get(p)) {
      changed.push(p);
    } else if (prev) {
      const m = meta.get(p)!;
      if (prev.size !== m.size || prev.mtime !== m.mtime) touched.push(p);
    }
  }
  return { removed, added, changed, touched };
}

/** Determines which files need edge analysis based on structural changes and language-specific rules. */
function determineEdgeSources(
  rels: string[],
  added: string[],
  removed: string[],
  changed: string[],
): { structural: boolean; csChanged: boolean; edgeSources: string[] } {
  const structural = added.length > 0 || removed.length > 0;
  const isCs = (p: string) => languageOf(p) === 'csharp';
  const changedSet = new Set(changed);
  const csChanged = changed.some(isCs) || (structural && rels.some(isCs));
  const edgeSources = rels.filter((p) => structural || changedSet.has(p) || (csChanged && isCs(p)));
  return { structural, csChanged, edgeSources };
}

/**
 * Bring the database in line with one service's files on disk. Unchanged files are skipped:
 * first by size + mtime (no read), then by MD5. Runs in one transaction under an advisory lock.
 */
export async function syncService(service: ServiceConfig, { pool, log = () => {} }: SyncOptions = {}): Promise<SyncStats> {
  const { name, root } = service;
  const ownPool = !pool;
  pool ??= createPool();
  try {
    await ensureSchema(pool);
    const rels = await crawl(root, service.ignoreDirs);

    return await inSyncTransaction(pool, async (client) => {
      const stored = await loadStoredFiles(client, name);
      const { texts, hashes, meta } = await collectFileMetadata(rels, root, stored);

      const textOf = (rel: string): string => {
        const t = texts.get(rel);
        if (t === undefined) throw new Error(`source not loaded: ${rel}`);
        return t;
      };

      const { removed, added, changed, touched } = detectFileChanges(rels, stored, hashes, meta);
      const stats: SyncStats = { service: name, scanned: rels.length, changed: changed.length, removed: removed.length, skipped: rels.length - changed.length };

      const record = (p: string): FileRecord => ({ path: p, hash: hashes.get(p)!, language: languageOf(p), size: meta.get(p)!.size, mtime: meta.get(p)!.mtime });

      await upsertFiles(client, name, touched.map(record));
      if (!changed.length && !removed.length) {
        await syncDocs(client, name, root, service, log); // docs can change without any code change
        await syncTranslations(client, service, rels, texts, changed, log);
        await syncGraphql(client, service, rels, texts, changed, log);
        await syncApi(client, service, rels, new Map(), changed, removed, texts, log);
        return stats;
      }

      const { structural, csChanged, edgeSources } = determineEdgeSources(rels, added, removed, changed);

      // Load any missing file contents for edge analysis
      await mapLimit(edgeSources.filter((rel) => !texts.has(rel)), IO_CONCURRENCY, async (rel) => {
        texts.set(rel, await readFile(path.join(root, rel), 'utf8'));
      });
      const resolve = createResolver(root, new Set(rels));
      const analyses = await analyzeAll(edgeSources, textOf, log);
      const packages = csChanged ? await readPackageReferences(root, service.ignoreDirs) : [];

      // Remove deleted files from the database
      await deleteFiles(client, name, removed);

      // Collect export rows for changed files
      const changedSet = new Set(changed);
      const exportRows: ExportRecord[] = [];
      for (const rel of edgeSources) {
        const analysis = analyses.get(rel) ?? EMPTY;
        if (changedSet.has(rel)) {
          for (const e of analysis.exports) exportRows.push({ path: rel, name: e.name, type: e.type, signature: e.signature, description: e.description, isDefault: e.name === analysis.defaultExport });
        }
      }

      // Field usage: which fields each file reads off values imported from another indexed file
      const fieldUsageRows: FieldUsageRecord[] = [];
      for (const rel of edgeSources) {
        for (const fu of analyses.get(rel)?.fieldUsage ?? []) {
          const exporter = resolve(rel, fu.source);
          if (!exporter || exporter === rel) continue;
          for (const { name: fieldName, count } of fu.fields) {
            fieldUsageRows.push({ importer: rel, path: exporter, entityName: fu.entityName, fieldName, usageCount: count });
          }
        }
      }

      // Build edge and dependency records
      const { edges, deps } = buildEdgesAndDeps(edgeSources, analyses, resolve, packages);

      // Add C# type-reference edges if any C# files changed
      if (csChanged) {
        const csAnalyses = new Map([...analyses].filter(([rel]) => languageOf(rel) === 'csharp'));
        for (const [from, tos] of resolveDotnetEdges(csAnalyses)) {
          for (const to of tos) edges.push({ from, to });
        }
      }

      // Write all changes to the database
      await upsertFiles(client, name, changed.map(record));
      await replaceExports(client, name, changed, exportRows);
      await replaceEdges(client, name, edgeSources, edges);
      await replaceExternalDeps(client, name, edgeSources, deps);
      await replaceFieldUsage(client, name, edgeSources, fieldUsageRows);

      // Recompute priority scores based on folder weights and inbound edges
      await recomputePriority(client, name);

      // Sync documentation files
      await syncDocs(client, name, root, service, log);
      await syncTranslations(client, service, rels, texts, changed, log);
      await syncGraphql(client, service, rels, texts, changed, log);
      await syncApi(client, service, rels, analyses, changed, removed, texts, log);

      return stats;
    });
  } finally {
    if (ownPool) await pool.end();
  }
}

/** Docs under the service root plus those in its `docsDirs`; paths are relative to the root (`../docs/a.md` outside it). */
export async function crawlServiceDocs(root: string, cfg: ServiceConfig, log: (m: string) => void = () => {}): Promise<string[]> {
  const rels = new Set(await crawlDocs(root, cfg.ignoreDirs));
  for (const dir of cfg.docsDirs) {
    const found = await crawlDocs(dir, cfg.ignoreDirs).catch((err: unknown) => {
      log(`${cfg.name}: docsDirs entry ${dir} is not readable, skipped: ${describeError(err)}`);
      return [] as string[];
    });
    for (const rel of found) rels.add(toPosix(path.relative(root, path.join(dir, rel))));
  }
  return [...rels].sort();
}

/** Sync documentation files separately from source code. */
async function syncDocs(client: pg.PoolClient, service: string, root: string, cfg: ServiceConfig, log: (m: string) => void): Promise<void> {
  const docRels = await crawlServiceDocs(root, cfg, log);
  const stored = await loadStoredDocs(client, service);

  const removed = [...stored.keys()].filter((p) => !docRels.includes(p));
  const added = docRels.filter((p) => !stored.has(p));

  // Compute hashes for changed detection
  const hashes = new Map<string, string>();
  for (const rel of docRels) {
    const content = await readFile(path.join(root, rel), 'utf8');
    hashes.set(rel, createHash('md5').update(content).digest('hex'));
  }

  const changed = getChangedDocPaths(docRels, stored, hashes);

  if (!removed.length && !added.length && !changed.length) return;

  log(`Syncing docs: ${added.length} added, ${changed.length} changed, ${removed.length} removed`);

  await deleteDocs(client, service, removed);

  const toExtract = [...added, ...changed];
  const extracted = await extractDocs(root, toExtract);
  const docRecords: DocRecord[] = extracted.map((d) => ({ ...d, service }));

  await upsertDocs(client, service, docRecords);
}

/**
 * Locale files (key -> text per language) and the source lines that use each key. Locale files are skipped by
 * size + mtime then MD5 like source files. Usages are rescanned for changed source files only, or for all of them
 * the first time and whenever `translations.functions` / `attributes` change.
 */
async function syncTranslations(
  client: pg.PoolClient,
  service: ServiceConfig,
  sources: string[],
  texts: Map<string, string>,
  changed: string[],
  log: (m: string) => void,
): Promise<void> {
  const { name, root } = service;
  if (!config.translations.enabled) return;

  const localeRels = await walkFiles(root, service.ignoreDirs, (n) => TRANSLATION_EXTENSIONS.includes(path.extname(n).toLowerCase()))
    .then((all) => all.filter(isTranslationFile));
  const stored = await loadStoredTranslationFiles(client, name);
  const removed = [...stored.keys()].filter((p) => !localeRels.includes(p));
  const records: TranslationFileRecord[] = [];
  await mapLimit(localeRels, IO_CONCURRENCY, async (rel) => {
    const abs = path.join(root, rel);
    const st = await stat(abs);
    const size = st.size;
    const mtime = Math.floor(st.mtimeMs);
    const prev = stored.get(rel);
    if (size > config.translations.maxFileBytes) {
      log(`translations: ${rel} is ${size} bytes, over translations.maxFileBytes, skipped`);
      if (prev) removed.push(rel);
      return;
    }
    if (config.sync.mtimePrecheck && prev && prev.size === size && prev.mtime === mtime) return;
    const text = await readFile(abs, 'utf8');
    const hash = md5(text);
    if (prev?.hash === hash) {
      return;
    }
    const parsed = parseLocaleFile(rel, text);
    if (!parsed) {
      if (prev) removed.push(rel);
      return;
    }
    records.push({ path: rel, hash, size, mtime, ...parsed });
  });
  await deleteTranslationFiles(client, name, removed);
  await replaceTranslationFiles(client, name, records);
  if (records.length || removed.length) log(`Syncing translations: ${records.length} locale files changed, ${removed.length} removed`);

  const signature = usageScanSignature();
  const rescan = (await getUsageScanState(client, name)) !== signature;
  const changedSet = new Set(changed);
  const scan = sources.filter((rel) => languageOf(rel) !== null && (rescan || changedSet.has(rel)));
  if (!scan.length && !rescan) return;
  const rows: TranslationUsageRecord[] = [];
  await mapLimit(scan, IO_CONCURRENCY, async (rel) => {
    const text = texts.get(rel) ?? (await readFile(path.join(root, rel), 'utf8'));
    for (const u of findTranslationUsages(text, languageOf(rel)!)) rows.push({ path: rel, ...u });
  });
  await replaceTranslationUsage(client, name, scan, rows);
  if (rescan) await setUsageScanState(client, name, signature);
}

/**
 * GraphQL names: schema and operation files (`.graphql`, hash-tracked like locale files) and the `gql`/`graphql`
 * templates embedded in changed TypeScript and Python files. Embedded documents are rescanned for all files the
 * first time and when `graphql.*` settings change. Rows of deleted files are pruned.
 */
async function syncGraphql(
  client: pg.PoolClient,
  service: ServiceConfig,
  sources: string[],
  texts: Map<string, string>,
  changed: string[],
  log: (m: string) => void,
): Promise<void> {
  const { name, root } = service;
  if (!config.graphql.enabled) return;

  const isGql = (n: string) => GRAPHQL_EXTENSIONS.includes(path.extname(n).toLowerCase());
  const found = new Set((await walkFiles(root, service.ignoreDirs, isGql)));
  for (const dir of service.graphqlDirs) {
    const extra = await walkFiles(dir, service.ignoreDirs, isGql).catch((err: unknown) => {
      log(`${name}: graphqlDirs entry ${dir} is not readable, skipped: ${describeError(err)}`);
      return [] as string[];
    });
    for (const rel of extra) found.add(toPosix(path.relative(root, path.join(dir, rel))));
  }
  const gqlRels = [...found].sort().filter(isGraphqlFile);
  const stored = await loadStoredGraphqlFiles(client, name);
  const records: GraphqlFileRecord[] = [];
  await mapLimit(gqlRels, IO_CONCURRENCY, async (rel) => {
    const st = await stat(path.join(root, rel));
    const prev = stored.get(rel);
    const size = st.size;
    const mtime = Math.floor(st.mtimeMs);
    if (size > config.graphql.maxFileBytes) {
      log(`graphql: ${rel} is ${size} bytes, over graphql.maxFileBytes, skipped`);
      return;
    }
    if (config.sync.mtimePrecheck && prev && prev.size === size && prev.mtime === mtime) return;
    const text = await readFile(path.join(root, rel), 'utf8');
    const hash = md5(text);
    if (prev?.hash === hash) return;
    const rows = parseGraphqlText(text);
    if (!rows) log(`graphql: ${rel} is not valid GraphQL, skipped`);
    records.push({ path: rel, hash, size, mtime, rows: rows ?? [] });
  });
  await replaceGraphqlFiles(client, name, records);
  if (records.length) log(`Syncing graphql: ${records.length} schema/operation files changed`);

  const signature = graphqlScanSignature();
  const rescan = (await getGraphqlScanState(client, name)) !== signature;
  const changedSet = new Set(changed);
  const scan = sources.filter((rel) => {
    const lang = languageOf(rel);
    return (lang === 'typescript' || lang === 'python') && isGraphqlSource(rel) && (rescan || changedSet.has(rel));
  });
  const rows: GraphqlRowRecord[] = [];
  await mapLimit(scan, IO_CONCURRENCY, async (rel) => {
    const text = texts.get(rel) ?? (await readFile(path.join(root, rel), 'utf8'));
    for (const r of findEmbeddedGraphql(text, languageOf(rel)!)) rows.push({ path: rel, ...r });
  });
  await replaceGraphqlRows(client, name, scan, rows);
  await pruneGraphql(client, name, [...sources, ...gqlRels]);
  if (rescan) await setGraphqlScanState(client, name, signature);
}

/**
 * FastAPI endpoints. Each Python file's routers, includes, routes and models are kept as facts; when any Python file
 * changed or went away (or `api` was never scanned), the endpoints of the whole service are recomputed from all facts,
 * because the full path of a route depends on routers included in other files.
 */
async function syncApi(
  client: pg.PoolClient,
  service: ServiceConfig,
  rels: string[],
  analyses: Map<string, Analysis>,
  changed: string[],
  removed: string[],
  texts: Map<string, string>,
  log: (m: string) => void,
): Promise<void> {
  if (!config.api.enabled) return;
  const { name, root } = service;
  const isPy = (rel: string) => languageOf(rel) === 'python';
  const signature = '1';
  const rescan = (await getApiScanState(client, name)) !== signature;
  const pyChanged = changed.filter(isPy);
  if (!rescan && !pyChanged.length && !removed.some(isPy)) return;

  // Facts for the files to (re)read: from this sync's analyses, else run the extractor now.
  const wanted = rescan ? rels.filter(isPy) : pyChanged;
  const fresh = new Map<string, ApiFacts>();
  const missing = wanted.filter((rel) => !analyses.has(rel));
  for (const rel of wanted) if (analyses.has(rel) && analyses.get(rel)!.api) fresh.set(rel, analyses.get(rel)!.api!);
  if (missing.length) {
    const sources: Record<string, string> = {};
    await mapLimit(missing, IO_CONCURRENCY, async (rel) => {
      sources[rel] = texts.get(rel) ?? (await readFile(path.join(root, rel), 'utf8'));
    });
    try {
      for (const [rel, r] of Object.entries(await runExtractor(config.languages.python.command, [PY_EXTRACTOR], sources))) {
        if (r.api) fresh.set(rel, r.api);
      }
    } catch (err) {
      logFailure(log, 'python extractor failed (api)', err);
    }
  }
  await replaceApiFacts(client, name, wanted, fresh);

  const all = await loadApiFacts(client, name);
  const resolver = createResolver(root, new Set(rels));
  const { endpoints, models } = resolveEndpoints(all, resolver);
  await replaceApiEndpoints(client, name, endpoints, models);
  await setApiScanState(client, name, signature);
  if (endpoints.length) log(`Syncing api: ${endpoints.length} endpoints, ${models.length} models`);
}

/** Sync every configured service over one shared pool. */
export async function syncAll({ pool, log, services = config.services }: SyncOptions & { services?: ServiceConfig[] } = {}): Promise<SyncStats[]> {
  const ownPool = !pool;
  pool ??= createPool();
  try {
    const results: SyncStats[] = [];
    for (const service of services) results.push(await syncService(service, { pool, log }));
    return results;
  } finally {
    if (ownPool) await pool.end();
  }
}

/** CLI: `contract-rag index [--service=NAME] [--root=PATH]`. --root defines an ad-hoc single service. */
function parseArgs(argv: string[]): Record<string, string> {
  return Object.fromEntries(
    argv.filter((a) => a.startsWith('--')).map((a) => {
      const [k, ...v] = a.slice(2).split('=');
      return [k!, v.join('=')];
    }),
  );
}

export async function runIndexCli(argv: string[]): Promise<void> {
  const args = parseArgs(argv);

  // Handle reset commands
  if (args['reset-all'] !== undefined) {
    const pool = createPool();
    try {
      await ensureSchema(pool);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(7_340_121)');
        await deleteAll(client);
        await client.query('COMMIT');
        console.info('Database reset: all data deleted');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
    return;
  }

  if (args['reset']) {
    if (!args.service) {
      console.error('--reset requires --service=NAME');
      process.exitCode = 1;
      return;
    }
    const pool = createPool();
    try {
      await ensureSchema(pool);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(7_340_121)');
        await deleteService(client, args.service);
        await client.query('COMMIT');
        console.error(`Service reset: ${args.service} deleted`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
    return;
  }

  // Normal sync
  let services = config.services;
  if (args.root) services = [{ name: args.service ?? path.basename(path.resolve(args.root)), root: path.resolve(args.root), ignoreDirs: [], docsDirs: [], graphqlDirs: [] }];
  else if (args.service) services = services.filter((s) => s.name === args.service);
  try {
    const pool = createPool();
    try {
      console.log(await syncAll({ pool, services, log: (m) => console.error(m) }));
      await embedPending(pool, (m) => console.error(m));
    } finally {
      await pool.end();
    }
  } catch (err) {
    logError('index failed', err, true);
    process.exitCode = 1;
    return;
  }
  if (args.watch !== undefined) await watchUntilStopped(services);
}

/** `index --watch`: keep the index current while the process runs; Ctrl-C stops it. */
async function watchUntilStopped(services: ServiceConfig[]): Promise<void> {
  const pool = createPool();
  const stop = watchServices(services, async (service) => {
    try {
      const s = await syncService(service, { pool, log: (m) => console.error(m) });
      console.error(`[watch] ${service.name}: changed=${s.changed} removed=${s.removed}`);
      await embedPending(pool, (m) => console.error(m));
    } catch (err) {
      logError(`[watch] ${service.name}: sync failed`, err);
    }
  });
  console.error(`[watch] watching ${services.map((s) => s.name).join(', ')} (Ctrl-C to stop)`);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  stop();
  await pool.end();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runIndexCli(process.argv.slice(2));
