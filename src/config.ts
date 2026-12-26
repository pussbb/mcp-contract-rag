import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/** Name of the YAML config file, looked up in the working directory and its parents. */
export const CONFIG_FILE = 'contract-rag.yaml';

const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const int = z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v), z.number().int());
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be a plain PostgreSQL identifier');

/** Failure lines of common tools: node:test, TAP, Jest/Vitest, pytest, Go, tsc, dotnet, compilers. */
export const DEFAULT_FAILURE_PATTERN = String.raw`^\s*(✖|✗|✕|×|not ok\b|FAIL(ED)?\b|--- FAIL|E\s{3})|\berror( [A-Z]+\d+)?\s*:|\b[A-Z]\w*Error\b`;
const isRegExp = (source: string): boolean => {
  try {
    return Boolean(new RegExp(source));
  } catch {
    return false;
  }
};

const extensions = (defaults: string[]) => z.array(z.string()).default(defaults);

const schema = z.object({
  server: z.object({
    /** MCP server name reported to clients. */
    name: z.string().default('contract-rag'),
    /** Transport: 'stdio' (default) or 'http'. */
    transport: z.enum(['stdio', 'http']).default('stdio'),
    /** Port for HTTP transport (only used when transport is 'http'). */
    port: int.default(3000),
    /** Interface the HTTP transport listens on. Loopback by default: the endpoint has no authentication. */
    host: z.string().default('127.0.0.1'),
  }).prefault({}),
  database: z.object({
    url: z.string().default('postgres://postgres:postgres@localhost:45432/contract_rag'),
    /** PostgreSQL schema (namespace) that holds the tables. Created on first use. */
    schema: identifier.default('contract_rag'),
    poolSize: int.default(4),
  }).prefault({}),
  triage: z.object({
    enabled: bool.default(true),
    /**
     * `openai`: any OpenAI-compatible `/chat/completions` endpoint (LM Studio, Ollama, OpenAI, OpenRouter, Azure...).
     * `anthropic`: the Anthropic Messages API (`/v1/messages`).
     */
    provider: z.enum(['openai', 'anthropic']).default('openai'),
    /** API base URL. Defaults: `http://localhost:1234/v1` (openai, LM Studio), `https://api.anthropic.com` (anthropic). */
    url: z.string().optional(),
    /** Model name. Defaults: `local-model` (openai), `claude-haiku-5-5` (anthropic). */
    model: z.string().optional(),
    /** API key; falls back to OPENAI_API_KEY / ANTHROPIC_API_KEY. Not needed for a local server. Prefer `${ENV_VAR}` over a literal. */
    apiKey: z.string().optional(),
    /** Sampling temperature. Unset: 0 for openai, left out for anthropic (current Claude models reject it). `null` always leaves it out. */
    temperature: z.number().min(0).max(2).nullable().optional(),
    timeoutMs: int.default(8000),
    /** After a failed model call, skip the model for this long (ms) and return the ranked rows. 0 disables. */
    cooldownMs: int.default(60000),
    /** Max contracts kept after triage. */
    keep: int.default(3),
  }).prefault({}),
  /** The model behind `llm()` in plugins. Provider, url, model and key default to the ones in `triage`; `triage.enabled` does not matter. */
  llm: z.object({
    provider: z.enum(['openai', 'anthropic']).optional(),
    url: z.string().optional(),
    model: z.string().optional(),
    /** Falls back to `triage.apiKey` for the same url, then to OPENAI_API_KEY / ANTHROPIC_API_KEY. */
    apiKey: z.string().optional(),
    /** Unset: the same as `triage.temperature`. */
    temperature: z.number().min(0).max(2).nullable().optional(),
    /** Below the 60 s after which many MCP clients give up on a tool call. */
    timeoutMs: int.default(50000),
    /** Longer input is an error, never cut silently. */
    maxInputChars: int.default(60000),
    /** anthropic only: includes the model's thinking. */
    maxOutputTokens: int.default(8192),
  }).prefault({}),
  /** `contract-rag enrich`: descriptions written by the `llm` model for exports without a doc comment. Runs only on that command. */
  enrich: z.object({
    /** Entity types to describe. */
    types: z.array(z.string()).default(['function', 'hook', 'component', 'class']),
    /** Shorter definitions say all in their signature. */
    minLines: int.default(4),
    /** Requests at once. */
    parallel: int.default(4),
    /** Source code may go to a model on another machine. */
    allowRemote: bool.default(false),
  }).prefault({}),
  embeddings: z.object({
    /** Semantic search over exports with pgvector: off by default. Needs the `vector` extension (docker image pgvector/pgvector:pg18) and an OpenAI-compatible `/embeddings` endpoint. */
    enabled: bool.default(false),
    /** API base URL. Default: LM Studio, `http://localhost:1234/v1`. */
    url: z.string().default('http://localhost:1234/v1'),
    /** Embedding model name as the server lists it, e.g. `text-embedding-nomic-embed-text-v2-moe`. */
    model: z.string().default('text-embedding-nomic-embed-text-v2-moe'),
    /** Key for a hosted endpoint; falls back to OPENAI_API_KEY. Not needed for a local server. Prefer `${ENV_VAR}` over a literal. */
    apiKey: z.string().optional(),
    /** Vector size the model returns (768 for Nomic Embed Text v2). A reply of another size is an error. Changing it re-embeds everything. */
    dimensions: int.default(768),
    /** Prepended to every indexed text. Nomic models want `search_document: `; leave empty for models without prefixes. */
    documentPrefix: z.string().default(''),
    /** Prepended to every query. Nomic models want `search_query: `. */
    queryPrefix: z.string().default(''),
    /** Texts per embedding request while indexing. */
    batchSize: int.default(32),
    /** Per request timeout while indexing (a cold model can be slow to load). */
    timeoutMs: int.default(60000),
    /** Per request timeout for a search query; on failure the search is keyword-only. */
    queryTimeoutMs: int.default(3000),
    /** After a failed query embedding, skip the endpoint for this long (ms) and search by keywords only. 0 disables. */
    cooldownMs: int.default(60000),
    /** Nearest rows added to the keyword candidates per search. */
    candidateLimit: int.default(20),
    /** The `topCount` nearest rows (above `minSimilarity`) get this relevance instead of 3, so a close semantic match can outrank weak keyword matches. 3 disables the boost. */
    topRelevance: int.default(6),
    topCount: int.default(3),
    /** Cosine similarity (0..1) a row needs to count as a semantic match; calibrate on your model. */
    minSimilarity: z.number().min(0).max(1).default(0.5),
  }).prefault({}),
  search: z.object({
    /** Across services, each service's best `perServiceMin` matches (relevance >= `perServiceMinRelevance`) are kept even when other services outscore them. 0 disables. */
    perServiceMin: int.default(1),
    perServiceMinRelevance: int.default(3),
    /** Typo-tolerant name matching with pg_trgm word similarity (`resetpasword` finds `resetPassword`). Off by default. */
    fuzzy: z.object({
      enabled: bool.default(false),
      /** Trigram word similarity (0..1) a name needs to a query word; sets `pg_trgm.word_similarity_threshold` for every connection. Lower finds more typos and more noise. */
      minSimilarity: z.number().min(0.1).max(1).default(0.5),
      /** Query words shorter than this are matched exactly only. */
      minTokenLength: int.default(5),
    }).prefault({}),
    /** Rows fetched from PostgreSQL before triage. */
    tier1Limit: int.default(12),
    /** Per keyword search, rows kept from each candidate source (full-text rank, name match) for scoring. */
    candidateLimit: int.default(2000),
    /** Rows returned by the codebase://exports/high-priority resource. */
    resourceLimit: int.default(50),
    /** Row cap (SQL LIMIT) for list-style tools such as list_file_exports and find_symbol. */
    maxRows: int.default(500),
    /** Rows fetched per round trip when streaming results from PostgreSQL. */
    streamBatchSize: int.default(100),
    /** Row cap (SQL LIMIT) for the dependency graph resources. */
    graphLimit: int.default(5000),
  }).prefault({}),
  hooks: z.object({
    /** UserPromptSubmit hook: add matching internal contracts to the prompt before Claude starts. */
    context: z.object({
      enabled: bool.default(true),
      /** Max contracts injected. */
      limit: int.default(5),
      /** Minimum relevance score (3 = a query word appears in an entity name). */
      minRelevance: int.default(3),
      /** Prompts shorter than this are ignored. */
      minPromptChars: int.default(12),
      /** Cap on the injected text. */
      maxChars: int.default(1500),
    }).prefault({}),
    /** PreToolUse hook on Grep/Glob: point at the index when the pattern is an indexed symbol or file name. */
    nudge: z.object({
      enabled: bool.default(true),
      /** Max matches listed in the hint. */
      limit: int.default(3),
    }).prefault({}),
    /** SessionStart hook: sync the index and add a one-line summary per service. */
    session: z.object({
      enabled: bool.default(true),
    }).prefault({}),
  }).prefault({}),
  usage: z.object({
    /** Record MCP tool calls through the PostToolUse hook. */
    enabled: bool.default(true),
    /** Also store the tool arguments (they may contain search text). */
    storeInput: bool.default(true),
  }).prefault({}),
  sync: z.object({
    /** Skip reading a file when size and mtime match the stored values. */
    mtimePrecheck: bool.default(true),
    /** The MCP server syncs the index itself before answering a tool call (no PreToolUse hook needed). */
    onToolCall: bool.default(true),
    /** Skip that sync when one finished less than this many ms ago. */
    minIntervalMs: int.default(5000),
  }).prefault({}),
  ranking: z.object({
    inboundEdgeWeight: int.default(2),
    inboundEdgeCap: int.default(40),
    /** First matching case-insensitive path fragment wins; its weight is added to every export in the file. */
    folderWeights: z.array(z.object({ match: z.string(), weight: int })).default([
      { match: '/utils/', weight: 50 },
      { match: '/helpers/', weight: 50 },
      { match: '/extensions/', weight: 40 },
      { match: '/hooks/', weight: 40 },
      { match: '/shared/', weight: 30 },
      { match: '/lib/', weight: 30 },
      { match: '/services/', weight: 25 },
      { match: '/components/', weight: 20 },
    ]),
    /** Weight per field usage (destructured or member access). Default 0 to disable field-level ranking. */
    fieldUsageWeight: int.default(0),
    /** Cap on field usage bonus to prevent skewing. */
    fieldUsageCap: int.default(100),
  }).prefault({}),
  ignore: z.object({
    dirs: z.array(z.string()).default([
      'node_modules', 'fixtures', '__pycache__', '.venv', 'venv', 'site-packages', 'bin', 'obj', 'out',
      '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.idea', '.claude',
    ]),
    /** Regular expressions tested against the file name. */
    files: z.array(z.string()).default([
      '\\.(d\\.ts|test\\.[tj]sx?|spec\\.[tj]sx?|stories\\.[tj]sx?)$',
      '^(test_.*|conftest)\\.py$',
      '_test\\.py$',
      '\\.(g|generated|Designer)\\.cs$',
      '^(AssemblyInfo|GlobalUsings)\\.cs$',
    ]),
  }).prefault({}),
  languages: z.object({
    typescript: z.object({ extensions: extensions(['.ts', '.tsx', '.js', '.jsx', '.mjs']) }).prefault({}),
    python: z.object({ extensions: extensions(['.py']), command: z.string().default('python3') }).prefault({}),
    csharp: z.object({
      extensions: extensions(['.cs']),
      command: z.string().default('dotnet'),
      /** Build the Roslyn extractor on first use when it is missing. */
      autoBuild: bool.default(true),
    }).prefault({}),
  }).prefault({}),
  docs: z.object({
    /** File extensions to index as documentation. */
    extensions: z.array(z.string()).default(['.md', '.markdown', '.rst', '.txt']),
    /** Max tokens to send to local AI for relevance scoring. */
    maxTokens: int.default(4000),
    /** Candidates ranking below this (`ts_rank` x folder multiplier, as shown in results) are dropped before triage. 0 keeps all. Ranks depend on document length, so calibrate on your docs. */
    minRank: z.number().min(0).default(0),
    /** Documents returned by search_documents (snippets only; Read the file for the rest). */
    resultLimit: int.default(5),
    /** Max document length in characters for full-text search. */
    maxContentLength: int.default(100000),
    /** Folder-specific configurations for document indexing. */
    folders: z.array(z.object({
      /** Path pattern (case-insensitive) to match folder paths. */
      path: z.string(),
      /** Multiplier for relevance score (higher = more important). */
      multiplier: int.default(1),
      /** Whether to index this folder. */
      enabled: bool.default(true),
    })).default([]),
  }).prefault({}),
  translations: z.object({
    /** Index locale files (JSON, gettext `.po`, .NET `.resx`: key -> text per language) and the source lines that use each key, for `find_text`. */
    enabled: bool.default(true),
    /** Regular expression (case-insensitive) a `.json` path relative to the service root must match to count as a locale file (`.po` and `.resx` files always count). */
    pattern: z.string().default('(^|/)(locales?|i18n|translations?|langs?|languages?|messages|intl)/'),
    /** Per language, function names whose first string argument is a translation key: `t('a.b')`, `i18n.t('a.b')`, `_("a.b")`, `GetString("a.b")`. */
    functions: z.object({
      typescript: z.array(z.string()).default(['t', '$t', 'translate']),
      python: z.array(z.string()).default(['_', 'gettext', 'gettext_lazy', 'ngettext', 'pgettext', 't']),
      csharp: z.array(z.string()).default(['GetString', 'T', 'Translate']),
    }).prefault({}),
    /** C# localizer objects read with an indexer: `Localizer["a.b"]`, `_localizer["a.b"]`. */
    indexers: z.array(z.string()).default(['Localizer', '_localizer', 'localizer', 'L', 'Resources']),
    /** JSX/template attributes holding a key (TypeScript): `<Trans i18nKey="a.b" />`. */
    attributes: z.array(z.string()).default(['i18nKey']),
    /** Locale files larger than this many bytes are skipped. */
    maxFileBytes: int.default(2_000_000),
  }).prefault({}),
  graphql: z.object({
    /** Index GraphQL schemas (`.graphql`, `.gql`) and the operations in them and in `gql`/`graphql` templates, for `find_graphql`. */
    enabled: bool.default(true),
    /** Regular expression (case-insensitive) of paths to skip, generated code by default: it repeats every operation. */
    exclude: z.string().default('(^|/)(__generated__|generated|gql-generated)/|\\.generated\\.'),
    /** Schema and operation files larger than this many bytes are skipped. */
    maxFileBytes: int.default(5_000_000),
  }).prefault({}),
  api: z.object({
    /** Index FastAPI, Flask and Django endpoints (routes, parameters, request/response models) from Python source, for `find_endpoint`. */
    enabled: bool.default(true),
  }).prefault({}),
  /** Commands the agent may run by name (tests, lint, build) through `run_check`; results are stored for `check_results`. */
  checks: z.object({
    commands: z.array(z.object({
      name: z.string().regex(/^[A-Za-z0-9][\w.:-]*$/, 'use letters, digits, `_`, `-`, `.` and `:`'),
      /** A string runs through the shell; an array runs the program directly. */
      command: z.union([z.string().min(1), z.array(z.string()).min(1)]),
      /** Shown to the agent. */
      description: z.string().optional(),
      /** Relative to the config file. */
      cwd: z.string().default('.'),
      timeoutMs: int.default(600_000),
      /** Regular expression for output lines reported as failures. */
      failurePattern: z.string().default(DEFAULT_FAILURE_PATTERN).refine(isRegExp, 'must be a valid regular expression'),
    })).default([]).refine((cs) => new Set(cs.map((c) => c.name)).size === cs.length, 'check names must be unique'),
    /** Characters kept from the end of the output. */
    outputChars: int.default(4000),
    /** `run_check` answers `running` after this long; below the 60 s request timeout many MCP clients use. */
    waitMs: int.default(50_000),
  }).prefault({}),
  /** The project's own PostgreSQL databases, read-only, through `db_schema` and `db_query`. */
  databases: z.array(z.object({
    name: z.string().min(1),
    url: z.string().min(1),
    /** Let the agent write its own SELECT statements. Off: only the saved `queries`. */
    allowSql: bool.default(false),
    maxRows: int.default(100),
    timeoutMs: int.default(10_000),
    queries: z.array(z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      sql: z.string().min(1),
      /** Names of $1, $2, ... in order. */
      params: z.array(z.string()).default([]),
    })).default([]),
  })).default([]).refine((ds) => new Set(ds.map((d) => d.name)).size === ds.length, 'database names must be unique'),
  /** Modules with your own tools, paths relative to the config file. They run inside the server: list only code you trust. */
  plugins: z.array(z.object({
    path: z.string().min(1),
    /** `false`: not loaded, its tools are gone and its tables stay. */
    enabled: bool.default(true),
    /** Passed to the plugin as `options`. */
    options: z.record(z.string(), z.unknown()).default({}),
  })).default([]),
  services: z.array(z.object({
    name: z.string().min(1),
    /** Relative to the config file. */
    root: z.string().default('.'),
    /** Extra directory names to skip for this service only. */
    ignoreDirs: z.array(z.string()).default([]),
    /** Extra directories (relative to the config file) whose docs belong to this service, e.g. a `docs/` folder next to `root`. Indexed paths stay relative to `root`, so they look like `../docs/guide.md`. */
    docsDirs: z.array(z.string()).default([]),
    /** Extra directories (relative to the config file) whose `.graphql` / `.gql` files belong to this service, e.g. a `backend/` folder with the schema next to `root`. Indexed paths stay relative to `root`, so they look like `../backend/schema.graphql`. */
    graphqlDirs: z.array(z.string()).default([]),
  })).default([]),
});

export type Config = z.infer<typeof schema>;
export type Language = keyof Config['languages'];
export const LANGUAGES = ['typescript', 'python', 'csharp'] as const satisfies readonly Language[];

export interface ServiceConfig {
  name: string;
  /** Absolute root of the service; file paths in the DB are relative to it. */
  root: string;
  ignoreDirs: string[];
  /** Absolute directories with extra docs for this service. */
  docsDirs: string[];
  /** Absolute directories with extra GraphQL files for this service. */
  graphqlDirs: string[];
}

/** Replaces ${VAR} and ${VAR:-default} in every string value. */
function interpolate(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => process.env[name] ?? fallback ?? '');
  }
  if (Array.isArray(value)) return value.map(interpolate);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v)]));
  }
  return value;
}

/** The personal, untracked overrides next to a config file: `contract-rag.yaml` -> `contract-rag.local.yaml`. */
export const localConfigFile = (file: string): string => file.replace(/(\.ya?ml)?$/, (ext) => `.local${ext || '.yaml'}`);

/** Nearest config file from `dir` up to the root of its git repository (or of the file system), or null. */
export function findConfigFile(dir: string): string | null {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    const file = path.join(current, CONFIG_FILE);
    if (existsSync(file) || existsSync(localConfigFile(file))) return file;
    if (existsSync(path.join(current, '.git')) || current === path.dirname(current)) return null;
  }
}

/** `CONTRACT_RAG_CONFIG`, else the nearest file from the working directory, else from the project Claude Code has open. */
function defaultConfigFile(): string {
  if (process.env.CONTRACT_RAG_CONFIG) return path.resolve(process.env.CONTRACT_RAG_CONFIG);
  const project = process.env.CLAUDE_PROJECT_DIR;
  return findConfigFile(process.cwd()) ?? (project ? findConfigFile(project) : null) ?? path.resolve(CONFIG_FILE);
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Maps merge key by key; lists and plain values from `over` replace the ones in `base`. */
function merge(base: unknown, over: unknown): unknown {
  if (!isMap(base) || !isMap(over)) return over;
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(over)])].map((k) => [k, k in over ? merge(base[k], over[k]) : base[k]]));
}

export function loadConfig(file = defaultConfigFile()) {
  // A section without keys (`search:`, or everything under it commented out) parses as null; it means the defaults.
  const read = (f: string): unknown => {
    const doc: unknown = existsSync(f) ? (parse(readFileSync(f, 'utf8')) ?? {}) : {};
    return isMap(doc) ? Object.fromEntries(Object.entries(doc).filter(([, v]) => v !== null)) : doc;
  };
  const local = localConfigFile(file);
  const exists = existsSync(file) || existsSync(local);
  const raw = merge(read(file), read(local));
  const parsed = schema.safeParse(interpolate(raw));
  if (!parsed.success) {
    throw new Error(`Invalid ${exists ? [file, local].filter((f) => existsSync(f)).join(' + ') : 'default config'}:\n${z.prettifyError(parsed.error)}`);
  }
  const cfg = parsed.data;
  const baseDir = exists ? path.dirname(file) : process.cwd();
  const services: ServiceConfig[] = cfg.services.length
    ? cfg.services.map((s) => ({ name: s.name, root: path.resolve(baseDir, s.root), ignoreDirs: s.ignoreDirs, docsDirs: s.docsDirs.map((d) => path.resolve(baseDir, d)), graphqlDirs: s.graphqlDirs.map((d) => path.resolve(baseDir, d)) }))
    : [{ name: path.basename(baseDir), root: baseDir, ignoreDirs: [], docsDirs: [], graphqlDirs: [] }];
  return {
    ...cfg,
    file: exists ? file : null,
    baseDir,
    checks: { ...cfg.checks, commands: cfg.checks.commands.map((c) => ({ ...c, cwd: path.resolve(baseDir, c.cwd) })) },
    services,
    ignoreFiles: cfg.ignore.files.map((p) => new RegExp(p)),
  };
}

export const config = loadConfig();

const extensionToLanguage = new Map<string, Language>();
for (const lang of LANGUAGES) {
  for (const ext of config.languages[lang].extensions) extensionToLanguage.set(ext, lang);
}

export const SOURCE_EXTENSIONS = [...extensionToLanguage.keys()];

/** Language of a file by extension, or null when the extension is not configured. */
export function languageOf(file: string): Language | null {
  return extensionToLanguage.get(path.extname(file)) ?? null;
}
