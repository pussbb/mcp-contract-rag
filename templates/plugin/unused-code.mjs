// Finds exports whose name appears nowhere else in the source, keeps them in its own tables,
// and writes a Markdown report with what is new and what is gone since the last one.
// find_dead_code counts importing files, so it misses an unused export in a file that is imported for something else.
//
//   plugins:
//     - path: ./rag-plugins/unused-code.mjs
//       options:
//         report: ./unused-code.md      # written by unused_code_report, relative to contract-rag.yaml
//         searchDirs: [./tests]         # more folders that may use the code, such as tests outside a service root
//         ignore: ['^src/public/']      # regular expressions on `path` and `name`: never report these
//
// It compares names, not references: a name that also appears in a string, a comment or another module counts as used.
// So it misses some unused code, and code reached only by a computed name (getattr, reflection) can be listed wrongly.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SOURCE = /\.(?:[cm]?[jt]sx?|py|cs|cshtml|razor|vue|svelte|html?|json|ya?ml|toml)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'bin', 'obj', '__pycache__', 'venv', 'site-packages']);
const TEST = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec|stories)\.|(^|\/)(test_[^/]*|conftest)\.py$|_test\.py$/;
const MAX_BYTES = 1_000_000;
// Loaded by a framework or a tool through their file name.
const ENTRY_FILES = /\.config\.[cm]?[jt]s$|(^|\/)(migrations|alembic)\/|(^|\/)(page|layout|route|loading|error|not-found|middleware)\.[jt]sx?$/;
const ENTRY_NAMES = /^(main|__.*__)$/;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
// Decorators that only change the definition. Any other one (a route, a task, a fixture) registers it somewhere.
const PASSIVE_DECORATOR = /^@(?:[\w.]+\.)?(?:dataclass|lru_cache|cache|contextmanager|asynccontextmanager|final|total_ordering|unique|runtime_checkable)\b/;

async function* walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return; // a folder that is missing or unreadable holds no usages
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) yield* walk(file);
    } else if (SOURCE.test(entry.name)) yield file;
  }
}

/** Drops `export { a } from './a'`: passing a name on is not using it. Renamed entries stay, their users see another name. */
const withoutReexports = (text) => text.replace(/export\s+(?:type\s+)?\{([^}]*)\}\s*from\b/g, (_, names) => names.split(',').filter((n) => /\sas\s/.test(n)).join(','));

/** How often a file mentions its own export beyond declaring and exporting it. */
function ownUses(text, name) {
  const body = text
    .replace(/export\s+(?:type\s+)?\{[^}]*\}/g, '')
    .replace(/export\s+default\s+[A-Za-z_$][\w$]*\s*;?\s*$/gm, '')
    .replace(/__all__\s*\+?=\s*[[(][^\])]*[\])]/g, '');
  return (body.match(IDENTIFIER) ?? []).filter((id) => id === name).length - 1;
}

const isDefaultExport = (text, name) =>
  new RegExp(String.raw`export\s+default\s+(?:async\s+|abstract\s+)?(?:(?:function\*?|class)\s+)?(?:\w+\()*${RegExp.escape?.(name) ?? name.replace(/\$/g, '\\$')}(?![\w$])|\{[^}]*\b${name.replace(/\$/g, '\\$')}\s+as\s+default\b`).test(text);

/** Whether a decorator or attribute above the definition hands it to a framework. */
function isRegistered(text, name) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => new RegExp(String.raw`\b(?:def|class|interface|record|struct|enum)\s+${name.replace(/\$/g, '\\$')}(?![\w$])`).test(line));
  for (let i = at - 1; i >= 0 && lines[i].trim(); i--) {
    const line = lines[i].trim();
    if (/^(?:@|\[)/.test(line) && !PASSIVE_DECORATOR.test(line)) return true;
    if (/^(?:def|class|return|import|from)\b|^[}\]]?;?$/.test(line)) return false;
  }
  return false;
}

// Tables of this plugin, in a PostgreSQL schema of its own (<database.schema>_plugin_unused_code).
// Each entry runs once. Never edit one that has been used: append another.
const migrations = [
  `CREATE TABLE findings (
     service     TEXT NOT NULL,
     path        TEXT NOT NULL,
     name        TEXT NOT NULL,
     type        TEXT NOT NULL,
     kind        TEXT NOT NULL CHECK (kind IN ('unused', 'testsOnly', 'internal')),
     first_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
     resolved_at TIMESTAMPTZ,
     PRIMARY KEY (service, path, name)
   )`,
  `CREATE TABLE runs (
     id         INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     ran_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
     scope      TEXT NOT NULL,
     unused     INT NOT NULL,
     tests_only INT NOT NULL,
     internal   INT NOT NULL,
     added      INT NOT NULL,
     resolved   INT NOT NULL
   );
   CREATE INDEX runs_scope_idx ON runs (scope, id DESC)`,
];

// Stores the findings of one run in a single statement: new ones are added, known ones updated, missing ones marked resolved.
const SAVE_RUN = `
  WITH current AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS c(service text, path text, name text, type text, kind text)
  ), saved AS (
    INSERT INTO findings AS f (service, path, name, type, kind)
    SELECT service, path, name, type, kind FROM current
    ON CONFLICT (service, path, name) DO UPDATE
      SET type = EXCLUDED.type, kind = EXCLUDED.kind, last_seen = now(), resolved_at = NULL,
          first_seen = CASE WHEN f.resolved_at IS NULL THEN f.first_seen ELSE now() END
    RETURNING f.first_seen = now() AS added
  ), resolved AS (
    UPDATE findings f SET resolved_at = now()
     WHERE f.resolved_at IS NULL AND f.service = ANY($2::text[])
       AND NOT EXISTS (SELECT 1 FROM current c WHERE (c.service, c.path, c.name) = (f.service, f.path, f.name))
    RETURNING 1
  )
  INSERT INTO runs (scope, unused, tests_only, internal, added, resolved)
  SELECT $3, $4, $5, $6, (SELECT count(*) FROM saved WHERE added), (SELECT count(*) FROM resolved)
  RETURNING added, resolved`;

/** @param {import('mcp-contract-rag/src/plugins/types.js').PluginApi} api */
export default ({ z, query, store, options, services, baseDir }) => {
  const { report = './unused-code.md', searchDirs = [], ignore = [] } = options;
  const reportFile = path.resolve(baseDir, report);
  const ignored = ignore.map((source) => new RegExp(source));
  const names = services.map((s) => s.name);

  /** `query` returns at most 1000 rows, so read the exports in pages. */
  async function readExports(service) {
    const found = [];
    for (let last = 0; ;) {
      const { rows } = await query(
        `SELECT e.id, e.service_name AS service, e.file_path AS path, e.entity_name AS name, e.entity_type AS type,
                EXISTS (SELECT 1 FROM codebase_edges d WHERE d.service_name = e.service_name AND d.to_file = e.file_path) AS imported,
                EXISTS (SELECT 1 FROM codebase_api_endpoints a WHERE a.service_name = e.service_name AND a.file_path = e.file_path AND a.handler = e.entity_name) AS endpoint
           FROM codebase_exports e
          WHERE e.id > $1 AND e.service_name = ANY($2::text[])
          ORDER BY e.id LIMIT 1000`,
        [last, service ? [service] : names],
      );
      found.push(...rows);
      if (rows.length < 1000) return found;
      last = rows.at(-1).id;
    }
  }

  async function analyse(service) {
    const exports = await readExports(service);
    const wanted = new Set(exports.map((e) => e.name));
    const users = new Map(); // name -> files that mention it
    const texts = new Map(); // files with exports, by absolute path
    const root = new Map(services.map((s) => [s.name, s.root]));
    const fileOf = (e) => path.resolve(root.get(e.service), e.path);
    const exporting = new Set(exports.map(fileOf));
    const seen = new Set();
    for (const dir of [...services.map((s) => s.root), ...searchDirs.map((d) => path.resolve(baseDir, d))]) {
      for await (const file of walk(dir)) {
        if (seen.has(file) || file === reportFile) continue;
        seen.add(file);
        const text = await readFile(file, 'utf8').catch(() => '');
        if (exporting.has(file)) texts.set(file, text);
        if (text.length > MAX_BYTES) continue;
        for (const id of new Set(withoutReexports(text).match(IDENTIFIER))) {
          if (!wanted.has(id)) continue;
          if (users.has(id)) users.get(id).push(file);
          else users.set(id, [file]);
        }
      }
    }

    const items = [];
    let notFound = 0;
    for (const e of exports) {
      const file = fileOf(e);
      const text = texts.get(file);
      if (text === undefined) notFound++; // the index is behind the disk, or the walk skips the folder
      if (text === undefined || TEST.test(e.path)) continue;
      if (e.endpoint || ENTRY_FILES.test(e.path) || ENTRY_NAMES.test(e.name) || ignored.some((re) => re.test(e.path) || re.test(e.name))) continue;
      const others = (users.get(e.name) ?? []).filter((f) => f !== file);
      if (others.some((f) => !TEST.test(f))) continue;
      const own = ownUses(text, e.name);
      // The importer of a default export picks its own name for it, so an imported file is enough.
      if (e.imported && (own < 0 || isDefaultExport(text, e.name))) continue;
      if (isRegistered(text, e.name)) continue;
      const script = /\.[cm]?[jt]sx?$/.test(e.path);
      if (own > 0 && !script) continue; // only JavaScript and TypeScript have an `export` to remove
      const kind = own > 0 ? 'internal' : others.length ? 'testsOnly' : 'unused';
      items.push({ kind, service: e.service, path: e.path, name: e.name, type: e.type });
    }
    items.sort((a, b) => a.service.localeCompare(b.service) || a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    const counts = { unused: 0, testsOnly: 0, internal: 0 };
    for (const item of items) counts[item.kind]++;
    return { exports: exports.length, filesSearched: seen.size, ...(notFound ? { exportsNotChecked: notFound } : {}), counts, items };
  }

  const service = names.length ? z.enum(names).optional().describe('Limit to one indexed service') : z.string().optional();
  const kinds = {
    unused: 'Used nowhere: candidates for deletion',
    testsOnly: 'Used only by tests: delete together with the tests',
    internal: 'Used only inside its own file: remove `export`',
  };

  return {
    name: 'unused-code',
    migrations,
    instructions: '- unused exports, also inside imported files: unused_code; the full list as a file: unused_code_report',
    tools: [
      {
        name: 'unused_code',
        title: 'Unused exports by name',
        description: 'Exports whose name appears nowhere else in the source, also in files that are imported (find_dead_code misses those). `unused`: used nowhere; `testsOnly`: used only by tests; `internal`: used only in its own file. Candidates: grep for dynamic use before deleting.',
        inputSchema: z.object({
          service,
          kind: z.enum(['unused', 'testsOnly', 'internal']).default('unused'),
          path: z.string().optional().describe('Part of the file path'),
          limit: z.number().int().min(1).max(500).default(50),
        }),
        readOnly: true,
        needsIndex: true,
        async run(args) {
          const { items, ...summary } = await analyse(args.service);
          const matching = items.filter((i) => i.kind === args.kind && (!args.path || i.path.includes(args.path)));
          return {
            ...summary,
            matching: matching.length,
            ...(matching.length > args.limit ? { truncated: true } : {}),
            items: matching.slice(0, args.limit).map(({ kind, ...item }) => item),
          };
        },
      },
      {
        name: 'unused_code_report',
        title: 'Write the unused code report',
        description: `Stores the unused exports of this run and writes ${report}: a Markdown checklist with the date each one was first found, and the counts of earlier runs. Returns the counts, with what is new and resolved since the last run.`,
        inputSchema: z.object({ service }),
        needsIndex: true,
        async run(args) {
          const { items, ...summary } = await analyse(args.service);
          const scope = args.service ?? 'all services';
          const { unused, testsOnly, internal } = summary.counts;
          const [change] = await store.query(SAVE_RUN, [JSON.stringify(items), args.service ? [args.service] : names, scope, unused, testsOnly, internal]);
          const known = await store.query(`SELECT service, path, name, first_seen::date::text AS since FROM findings WHERE resolved_at IS NULL`);
          const since = new Map(known.map((f) => [JSON.stringify([f.service, f.path, f.name]), f.since]));
          const runs = await store.query(`SELECT to_char(ran_at, 'YYYY-MM-DD HH24:MI') AS at, unused, tests_only, internal, added, resolved FROM runs WHERE scope = $1 ORDER BY id DESC LIMIT 10`, [scope]);
          const lines = ['# Unused code', '', `${new Date().toISOString().slice(0, 10)}: ${summary.exports} exports checked by name in ${summary.filesSearched} files${args.service ? ` (service ${args.service})` : ''}. Check for dynamic use before deleting.`,
            '', '| Run | Unused | Only tests | Internal | New | Resolved |', '|---|---|---|---|---|---|',
            ...runs.map((r) => `| ${r.at} | ${r.unused} | ${r.tests_only} | ${r.internal} | ${r.added} | ${r.resolved} |`)];
          for (const [kind, title] of Object.entries(kinds)) {
            const group = items.filter((i) => i.kind === kind);
            if (!group.length) continue;
            lines.push('', `## ${title} (${group.length})`);
            let heading;
            for (const item of group) {
              const next = `${item.service}: ${item.path}`;
              if (next !== heading) lines.push('', `### ${next}`, '');
              heading = next;
              lines.push(`- [ ] \`${item.name}\` (${item.type}), since ${since.get(JSON.stringify([item.service, item.path, item.name]))}`);
            }
          }
          await writeFile(reportFile, `${lines.join('\n')}\n`);
          return { report: reportFile, ...summary, newSinceLastRun: change.added, resolvedSinceLastRun: change.resolved };
        },
      },
    ],
  };
};
