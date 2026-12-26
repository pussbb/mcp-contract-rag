import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { srcPath } from '../paths.js';
import { embedPending } from '../embeddings/index.js';
import { Breaker } from '../triage/breaker.js';
import { walkFiles } from './walk.js';
import { watchServices } from './watch.js';
import { describeError, logError } from '../log.js';
import { config, languageOf, SOURCE_EXTENSIONS, type Language, type ServiceConfig } from '../config.js';
import {
  createPool, deleteFiles, deleteService, deleteAll, ensureSchema, inSyncTransaction, loadStoredFiles, recomputePriority,
  replaceEdges, replaceExports, replaceExternalDeps, replaceFieldUsage, restoreGeneratedDescriptions, upsertFiles,
  type DependencyRecord, type EdgeRecord, type ExportRecord, type FieldUsageRecord, type FileRecord, type StoredFile,
  loadStoredDocs, upsertDocs, touchDocs, deleteDocs, type DocRecord,
  loadStoredTranslationFiles, deleteTranslationFiles, replaceTranslationFiles, replaceTranslationUsage, getUsageScanState, setUsageScanState,
  type TranslationFileRecord, type TranslationUsageRecord,
  loadStoredGraphqlFiles, replaceGraphqlFiles, replaceGraphqlRows, pruneGraphql, getGraphqlScanState, setGraphqlScanState,
  type GraphqlFileRecord, type GraphqlRowRecord,
  loadApiFacts, replaceApiFacts, replaceApiEndpoints, getApiScanState, setApiScanState,
} from '../db/index.js';
import { analyzeDotnet, packageForNamespace, resolveDotnetEdges } from './dotnet.js';
import { runExtractor } from './external.js';
import { definitionHash, definitionOf } from './definition.js';
import { analyzeSource, type Analysis } from './extract.js';
import { createResolver, externalPackage, type Resolver } from './resolve.js';
import { crawlDocs, extractDocs, getChangedDocPaths, isDocFile } from './docs.js';
import { resolveEndpoints, type ApiFacts } from './api.js';
import { findPothos } from './pothos.js';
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

/** Every file under a service root, listed once per sync and shared by the code, docs, translation and GraphQL steps. */
type Listing = readonly string[];

const isSourceFile = (rel: string): boolean => {
  const name = path.posix.basename(rel);
  return SOURCE_EXTENSIONS.includes(path.extname(name)) && !config.ignoreFiles.some((re) => re.test(name));
};

export async function crawl(root: string, extraIgnoreDirs: string[] = []): Promise<string[]> {
  return (await walkFiles(root, extraIgnoreDirs)).filter(isSourceFile);
}

/** Extracts NuGet package IDs from .csproj files in the service. */
async function readPackageReferences(root: string, listing: Listing): Promise<string[]> {
  const projects = listing.filter((rel) => rel.endsWith('.csproj'));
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
  stored: ReadonlyMap<string, StoredFile>,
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

/** After an extractor process failed, this process leaves it alone for a while: a failing C# build can take a minute, and every tool call syncs. */
const EXTRACTOR_COOLDOWN_MS = 5 * 60_000;
const extractorBreakers = { python: new Breaker(() => EXTRACTOR_COOLDOWN_MS), csharp: new Breaker(() => EXTRACTOR_COOLDOWN_MS) };

/** Runs an out-of-process extractor. Returns null when it failed now or within the cooldown. */
async function tryExtractor<T>(language: keyof typeof extractorBreakers, run: () => Promise<T>, log: (m: string) => void): Promise<T | null> {
  const breaker = extractorBreakers[language];
  if (breaker.isOpen) return null;
  try {
    return await run();
  } catch (err) {
    breaker.fail();
    logFailure(log, `${language} extractor failed`, err);
    return null;
  }
}

const runPythonExtractor = (sources: Record<string, string>, log: (m: string) => void) =>
  tryExtractor('python', () => runExtractor(config.languages.python.command, [PY_EXTRACTOR], sources), log);

/**
 * TypeScript is parsed in-process; Python and C# go through one extractor process each. When that process itself
 * fails, its files are returned in `failed` instead of as empty analyses, so the caller keeps what it has.
 */
async function analyzeAll(rels: string[], textOf: (rel: string) => string, log: (m: string) => void): Promise<{ analyses: Map<string, Analysis>; failed: Set<string> }> {
  const out = new Map<string, Analysis>();
  // Files whose extractor process did not run at all (missing runtime, crash), as opposed to files that do not parse.
  const failed = new Set<string>();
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
    const parsed = await runPythonExtractor(py, log);
    if (!parsed) for (const rel of Object.keys(py)) failed.add(rel);
    for (const [rel, r] of Object.entries(parsed ?? {})) {
      if (r.error) log(`parse failed: ${rel}: ${r.error}`);
      out.set(rel, r.error ? EMPTY : { exports: r.exports, imports: r.imports, fieldUsage: [], ...(r.api ? { api: r.api } : {}) });
    }
  }
  if (Object.keys(cs).length) {
    const parsed = await tryExtractor('csharp', () => analyzeDotnet(cs, log), log);
    if (!parsed) for (const rel of Object.keys(cs)) failed.add(rel);
    for (const [rel, a] of parsed ?? []) out.set(rel, a);
  }
  return { analyses: out, failed };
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
    const listing: Listing = await walkFiles(root, service.ignoreDirs);
    const rels = listing.filter(isSourceFile);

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
        await syncDocs(client, service, listing, log); // docs can change without any code change
        await syncTranslations(client, service, listing, rels, texts, changed, log);
        await syncGraphql(client, service, listing, rels, texts, changed, log);
        await syncApi(client, service, rels, new Map(), changed, removed, texts, log);
        return stats;
      }

      const { csChanged, edgeSources: candidates } = determineEdgeSources(rels, added, removed, changed);

      // Load any missing file contents for edge analysis
      await mapLimit(candidates.filter((rel) => !texts.has(rel)), IO_CONCURRENCY, async (rel) => {
        texts.set(rel, await readFile(path.join(root, rel), 'utf8'));
      });
      const resolve = createResolver(root, new Set(rels));
      const { analyses, failed } = await analyzeAll(candidates, textOf, log);
      // A file its extractor could not read keeps its old rows and is stored without a hash, so a later sync retries it.
      const edgeSources = candidates.filter((rel) => !failed.has(rel));
      const analyzed = changed.filter((rel) => !failed.has(rel));
      const retry = changed.filter((rel) => failed.has(rel));
      if (retry.length) log(`${name}: ${retry.length} files not analyzed because their extractor failed; keeping the previous index and retrying later`);
      const packages = csChanged ? await readPackageReferences(root, listing) : [];

      // Remove deleted files from the database
      await deleteFiles(client, name, removed);

      // Collect export rows for changed files
      const changedSet = new Set(analyzed);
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
      await upsertFiles(client, name, [...analyzed.map(record), ...retry.map((p) => ({ ...record(p), hash: '', mtime: 0 }))]);
      await replaceExports(client, name, analyzed, exportRows);
      await restoreGeneratedDescriptions(client, name, analyzed, (rel, entity) => {
        const source = definitionOf(textOf(rel), entity);
        return source && definitionHash(source);
      });
      await replaceEdges(client, name, edgeSources, edges);
      await replaceExternalDeps(client, name, edgeSources, deps);
      await replaceFieldUsage(client, name, edgeSources, fieldUsageRows);

      // Recompute priority scores based on folder weights and inbound edges
      await recomputePriority(client, name);

      // Sync documentation files
      await syncDocs(client, service, listing, log);
      await syncTranslations(client, service, listing, rels, texts, changed, log);
      await syncGraphql(client, service, listing, rels, texts, changed, log);
      await syncApi(client, service, rels, analyses, analyzed, removed, texts, log);

      return stats;
    });
  } finally {
    if (ownPool) await pool.end();
  }
}

/** Docs under the service root plus those in its `docsDirs`; paths are relative to the root (`../docs/a.md` outside it). */
export async function crawlServiceDocs(root: string, cfg: ServiceConfig, log: (m: string) => void = () => {}, listing?: Listing): Promise<string[]> {
  const rels = new Set((listing ?? (await walkFiles(root, cfg.ignoreDirs))).filter(isDocFile));
  for (const dir of cfg.docsDirs) {
    const found = await crawlDocs(dir, cfg.ignoreDirs).catch((err: unknown) => {
      log(`${cfg.name}: docsDirs entry ${dir} is not readable, skipped: ${describeError(err)}`);
      return [] as string[];
    });
    for (const rel of found) rels.add(toPosix(path.relative(root, path.join(dir, rel))));
  }
  return [...rels].sort();
}

/** Syncs documentation files. Like source files, they are skipped by size + mtime first, then by MD5. */
async function syncDocs(client: pg.PoolClient, cfg: ServiceConfig, listing: Listing, log: (m: string) => void): Promise<void> {
  const { name: service, root } = cfg;
  const docRels = await crawlServiceDocs(root, cfg, log, listing);
  const stored = await loadStoredDocs(client, service);
  const { hashes, meta } = await collectFileMetadata(docRels, root, stored);

  const removed = [...stored.keys()].filter((p) => !hashes.has(p));
  const added = docRels.filter((p) => !stored.has(p));
  const changed = getChangedDocPaths(docRels, stored, hashes);
  const touched = docRels.filter((p) => {
    const prev = stored.get(p);
    const m = meta.get(p)!;
    return prev?.hash === hashes.get(p) && (prev?.size !== m.size || prev?.mtime !== m.mtime);
  });

  await touchDocs(client, service, touched.map((p) => ({ path: p, ...meta.get(p)! })));
  if (!removed.length && !added.length && !changed.length) return;

  log(`Syncing docs: ${added.length} added, ${changed.length} changed, ${removed.length} removed`);
  await deleteDocs(client, service, removed);
  const extracted = await extractDocs(root, [...added, ...changed]);
  await upsertDocs(client, service, extracted.map((d) => ({ ...d, service })));
}

/**
 * Locale files (key -> text per language) and the source lines that use each key. Locale files are skipped by
 * size + mtime then MD5 like source files. Usages are rescanned for changed source files only, or for all of them
 * the first time and whenever `translations.functions` / `attributes` change.
 */
async function syncTranslations(
  client: pg.PoolClient,
  service: ServiceConfig,
  listing: Listing,
  sources: string[],
  texts: Map<string, string>,
  changed: string[],
  log: (m: string) => void,
): Promise<void> {
  const { name, root } = service;
  if (!config.translations.enabled) return;

  const localeRels = listing.filter((rel) => TRANSLATION_EXTENSIONS.includes(path.extname(rel).toLowerCase()) && isTranslationFile(rel));
  const stored = await loadStoredTranslationFiles(client, name);
  const current = new Set(localeRels);
  const removed = [...stored.keys()].filter((p) => !current.has(p));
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
 * templates embedded in changed TypeScript and Python files, and the types and fields that Pothos code defines. Embedded documents are rescanned for all files the
 * first time and when `graphql.*` settings change. Rows of deleted files are pruned.
 */
async function syncGraphql(
  client: pg.PoolClient,
  service: ServiceConfig,
  listing: Listing,
  sources: string[],
  texts: Map<string, string>,
  changed: string[],
  log: (m: string) => void,
): Promise<void> {
  const { name, root } = service;
  if (!config.graphql.enabled) return;

  const isGql = (n: string) => GRAPHQL_EXTENSIONS.includes(path.extname(n).toLowerCase());
  const found = new Set(listing.filter(isGql));
  for (const dir of service.graphqlDirs) {
    const extra = await walkFiles(dir, service.ignoreDirs).then((all) => all.filter(isGql)).catch((err: unknown) => {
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
  const resolver = createResolver(root, new Set(sources));
  const rows: GraphqlRowRecord[] = [];
  await mapLimit(scan, IO_CONCURRENCY, async (rel) => {
    const text = texts.get(rel) ?? (await readFile(path.join(root, rel), 'utf8'));
    for (const r of findEmbeddedGraphql(text, languageOf(rel)!)) rows.push({ path: rel, ...r });
    if (languageOf(rel) !== 'typescript') return;
    // A type from another file: store the file instead of the specifier.
    for (const r of findPothos(text, rel)) rows.push({ path: rel, ...r, ...(r.kind === 'resolver' && r.type ? { type: resolver(rel, r.type) ?? '' } : {}) });
  });
  await replaceGraphqlRows(client, name, scan, rows);
  await pruneGraphql(client, name, [...sources, ...gqlRels]);
  if (rescan) await setGraphqlScanState(client, name, signature);
}

/**
 * FastAPI, Flask and Django endpoints. Each Python file's routers, includes, routes and models are kept as facts; when any Python file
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
  const signature = '3'; // raise it when the extractor learns something, so that unchanged files are read again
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
    const parsed = await runPythonExtractor(sources, log);
    if (!parsed) return; // keep the stored endpoints; the scan state is unchanged, so a later sync tries again
    for (const [rel, r] of Object.entries(parsed)) if (r.api) fresh.set(rel, r.api);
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

/** Runs a delete in one transaction under the sync lock, on a pool of its own. */
async function runReset(reset: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const pool = createPool();
  try {
    await ensureSchema(pool);
    await inSyncTransaction(pool, reset);
  } finally {
    await pool.end();
  }
}

export async function runIndexCli(argv: string[]): Promise<void> {
  const args = parseArgs(argv);

  if (args['reset-all'] !== undefined) {
    await runReset(deleteAll);
    console.info('Database reset: all data deleted');
    return;
  }

  if (args.reset !== undefined) {
    const service = args.service;
    if (!service) {
      console.error('--reset requires --service=NAME');
      process.exitCode = 1;
      return;
    }
    await runReset((client) => deleteService(client, service));
    console.error(`Service reset: ${service} deleted`);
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
