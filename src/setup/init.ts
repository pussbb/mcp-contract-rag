import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { CONFIG_FILE, localConfigFile } from '../config.js';
import { installHooks, installSkill, mcpAddCommand } from '../hooks/install.js';
import { ensureIgnored, writeIfChanged } from './files.js';
import { detectLauncher, mcpServerEntry, PACKAGE, type Launcher } from './launcher.js';

const MANIFEST = /^(package\.json|pyproject\.toml|setup\.py|requirements\.txt|.*\.(csproj|sln|slnx))$/;
/** Folders that usually group several packages. */
const GROUPS = ['apps', 'packages', 'services'];

const subdirs = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => e.name).sort()
    : [];
const hasManifest = (dir: string): boolean => readdirSync(dir).some((name) => MANIFEST.test(name));

/** One service per package folder when the root has no `src` of its own; otherwise the whole project is one service. */
export function detectServices(projectDir: string): { name: string; root: string }[] {
  const whole = [{ name: path.basename(projectDir), root: '.' }];
  if (existsSync(path.join(projectDir, 'src'))) return whole;
  const candidates = [...subdirs(projectDir), ...GROUPS.flatMap((g) => subdirs(path.join(projectDir, g)).map((d) => `${g}/${d}`))];
  const roots = candidates.filter((rel) => hasManifest(path.join(projectDir, rel)));
  if (!roots.length) return whole;
  const names = roots.map((rel) => path.basename(rel));
  return roots.map((rel, i) => ({ name: names.filter((n) => n === names[i]).length > 1 ? rel.replaceAll('/', '-') : names[i]!, root: rel }));
}

/** A schema per project, so projects that share the database never mix their rows. */
export const schemaName = (projectDir: string): string =>
  `contract_rag_${path.basename(projectDir).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`.slice(0, 63).replace(/_+$/, '');

export const configText = (projectDir: string): string => `# contract-rag configuration, shared with everyone who works on this project.
# Personal values (database URL, model, API key) go into ${localConfigFile(CONFIG_FILE)}, which overrides this file:
#   npx contract-rag config set database.url postgres://...

database:
  # Not DATABASE_URL: that usually names the project's own database.
  url: \${CONTRACT_RAG_DATABASE_URL:-postgres://postgres:postgres@localhost:45432/contract_rag}
  schema: ${schemaName(projectDir)}

# Lets a local or hosted model narrow the search results. Works without one.
triage:
  enabled: false

${stringify({ services: detectServices(projectDir) })}`;

/** The package manager whose lockfile is in the project, npm without one. */
export function addCommand(projectDir: string, spec: string): string[] {
  const has = (name: string) => existsSync(path.join(projectDir, name));
  if (has('pnpm-lock.yaml')) return ['pnpm', 'add', '-D', spec];
  if (has('yarn.lock')) return ['yarn', 'add', '-D', spec];
  if (has('bun.lock') || has('bun.lockb')) return ['bun', 'add', '-d', spec];
  return ['npm', 'install', '--save-dev', spec];
}

/** Adds the server to `.mcp.json`, keeping every other entry and an existing contract-rag entry that is not ours. */
export function registerServer(projectDir: string, launcher: Launcher): 'written' | 'unchanged' | 'kept' | 'skipped' {
  const entry = mcpServerEntry(launcher);
  if (!entry) return 'skipped';
  const file = path.join(projectDir, '.mcp.json');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const json = (text.trim() ? JSON.parse(text) : {}) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
  const current = json.mcpServers?.['contract-rag'];
  if (current && !(current.command === 'npx' && current.args?.at(-1) === 'serve')) return 'kept';
  if (current && current.args?.join(' ') === entry.args.join(' ')) return 'unchanged';
  json.mcpServers = { ...json.mcpServers, 'contract-rag': { ...current, ...entry } };
  writeIfChanged(file, `${JSON.stringify(json, null, 2)}\n`);
  return 'written';
}

export const INIT_FLAGS = ['--no-install', '--no-mcp', '--no-hooks', '--no-skill', '--shared', '--allow-tools'];

/** `contract-rag init [dir]`: sets a project up. Safe to repeat: existing files are kept or updated, never replaced. */
export function runInit(args: string[]): void {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const unknown = [...flags].filter((f) => !INIT_FLAGS.includes(f));
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(', ')}. Options: ${INIT_FLAGS.join(' ')}`);
    process.exitCode = 1;
    return;
  }
  const projectDir = path.resolve(args.find((a) => !a.startsWith('--')) ?? '.');
  if (!existsSync(projectDir)) {
    console.error(`${projectDir} does not exist`);
    process.exitCode = 1;
    return;
  }

  let launcher = detectLauncher(projectDir);
  if (launcher.kind === 'npx' && !flags.has('--no-install') && existsSync(path.join(projectDir, 'package.json'))) {
    const [program, ...rest] = addCommand(projectDir, launcher.spec!);
    console.log(`Installing: ${program} ${rest.join(' ')}`);
    const { status } = spawnSync(program!, rest, { cwd: projectDir, stdio: 'inherit', shell: process.platform === 'win32' });
    launcher = detectLauncher(projectDir);
    if (launcher.kind !== 'local') console.log(`Could not install ${PACKAGE} in the project${status ? ` (exit code ${status})` : ''}; using npx instead.`);
  }

  const configFile = path.join(projectDir, CONFIG_FILE);
  if (existsSync(configFile)) console.log(`Kept     ${CONFIG_FILE}`);
  else {
    writeIfChanged(configFile, configText(projectDir));
    console.log(`Wrote    ${CONFIG_FILE}`);
  }
  const localName = localConfigFile(CONFIG_FILE);
  if (ensureIgnored(projectDir, localName)) console.log(`Ignored  ${localName} in .gitignore`);

  if (!flags.has('--no-mcp')) {
    const result = registerServer(projectDir, launcher);
    if (result === 'skipped') console.log(`Register the MCP server yourself:\n  cd ${projectDir} && ${mcpAddCommand(projectDir)}`);
    else console.log(`${result === 'written' ? 'Wrote   ' : 'Kept    '} .mcp.json${result === 'kept' ? ' (it has its own contract-rag entry)' : ''}`);
  }
  if (!flags.has('--no-hooks')) {
    if (launcher.kind === 'npx') console.log('Skipped  hooks: they run on every prompt, and starting npx each time is slow. Install the package in the project to use them.');
    else {
      const { file, changed } = installHooks({ projectDir, shared: flags.has('--shared'), allowTools: flags.has('--allow-tools') });
      console.log(`${changed ? 'Wrote   ' : 'Kept    '} ${path.relative(projectDir, file)}`);
    }
  }
  if (!flags.has('--no-skill')) {
    const { file, changed } = installSkill(projectDir);
    console.log(`${changed ? 'Wrote   ' : 'Kept    '} ${path.relative(projectDir, file)}`);
  }

  const run = launcher.kind === 'npx' ? `npx -y ${launcher.spec}` : launcher.kind === 'local' ? 'npx contract-rag' : 'contract-rag';
  console.log(`
Next:
  1. Check the services in ${CONFIG_FILE}
  2. ${run} db up      start the bundled PostgreSQL (Docker), or set database.url to your own
  3. ${run} index      build the index
  4. Restart Claude Code in the project`);
}
