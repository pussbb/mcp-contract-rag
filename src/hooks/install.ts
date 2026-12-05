import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { repoRoot } from '../paths.js';

const TSX = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
const CLI = path.join(repoRoot, 'src', 'cli.ts');
const DIST_CLI = path.join(repoRoot, 'dist', 'cli.js');

const newestMtime = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((max, e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'dotnet' || e.name === 'python' ? max : Math.max(max, newestMtime(p));
    return e.name.endsWith('.ts') ? Math.max(max, statSync(p).mtimeMs) : max;
  }, 0);

/** `missing`: no `yarn build` yet; `stale`: a source file is newer than dist/cli.js; `fresh`: safe to run. */
export function distStatus(): 'missing' | 'stale' | 'fresh' {
  if (!existsSync(DIST_CLI)) return 'missing';
  return newestMtime(path.join(repoRoot, 'src')) > statSync(DIST_CLI).mtimeMs ? 'stale' : 'fresh';
}

/** The compiled build starts ~10x faster than tsx, so hooks and the server use it when it is current. */
const runner = (): string => (distStatus() === 'fresh' ? `node ${quote(DIST_CLI)}` : `${quote(TSX)} ${quote(CLI)}`);

const quote = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
const command = (hook: string) => `${runner()} hook ${hook}`;

interface HookGroup {
  matcher?: string;
  hooks: { type: string; command: string; timeout?: number }[];
}
type Settings = { hooks?: Record<string, HookGroup[]>; permissions?: { allow?: string[] } & Record<string, unknown> } & Record<string, unknown>;

/** Permission rule that lets the read-only contract-rag tools run without a prompt. */
export const ALLOW_RULE = 'mcp__contract-rag';

const MCP_MATCHER = 'mcp__contract-rag__.*';

/** Hooks this project provides: which event, which tools, which `contract-rag hook` handler. */
export const HOOKS: { event: string; matcher?: string; hook: string; timeout: number }[] = [
  { event: 'PostToolUse', matcher: MCP_MATCHER, hook: 'usage', timeout: 10 },
  { event: 'PreToolUse', matcher: 'Grep|Glob', hook: 'nudge', timeout: 5 },
  { event: 'UserPromptSubmit', hook: 'context', timeout: 10 },
  { event: 'SessionStart', hook: 'session', timeout: 30 },
];

const isOurs = (cmd: string) => (cmd.includes(CLI) || cmd.includes(DIST_CLI)) && / hook \w+$/.test(cmd);

export interface InstallOptions {
  projectDir: string;
  /** Write the committed .claude/settings.json instead of .claude/settings.local.json. */
  shared?: boolean;
  uninstall?: boolean;
  /** Also add `permissions.allow: [mcp__contract-rag]`, so the read-only tools run without prompts. */
  allowTools?: boolean;
}

/**
 * Adds (or removes) the contract-rag hooks in a project's Claude Code settings, leaving every
 * other setting and hook alone. Running it twice changes nothing. Paths are absolute, so the
 * default target is the untracked settings.local.json.
 */
export function installHooks({ projectDir, shared = false, uninstall = false, allowTools = false }: InstallOptions): { file: string; changed: boolean } {
  const file = path.join(projectDir, '.claude', shared ? 'settings.json' : 'settings.local.json');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const settings: Settings = before.trim() ? (JSON.parse(before) as Settings) : {};
  const hooks = (settings.hooks ??= {});

  // Drop our previous entries first, so install also repairs moved checkouts.
  for (const [event, groups] of Object.entries(hooks)) {
    const kept = groups
      .map((g) => ({ ...g, hooks: g.hooks.filter((h) => !isOurs(h.command)) }))
      .filter((g) => g.hooks.length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!uninstall) {
    for (const h of HOOKS) {
      (hooks[h.event] ??= []).push({
        ...(h.matcher ? { matcher: h.matcher } : {}),
        hooks: [{ type: 'command', command: command(h.hook), timeout: h.timeout }],
      });
    }
  }
  if (!Object.keys(hooks).length) delete settings.hooks;

  // The allow rule is ours only when the user asked for it (or on uninstall, to remove it again).
  if (settings.permissions?.allow && (allowTools || uninstall)) {
    settings.permissions.allow = settings.permissions.allow.filter((r) => r !== ALLOW_RULE);
  }
  if (allowTools && !uninstall) {
    const permissions = (settings.permissions ??= {});
    permissions.allow = [...(permissions.allow ?? []), ALLOW_RULE];
  }
  if (settings.permissions?.allow && !settings.permissions.allow.length) delete settings.permissions.allow;
  if (settings.permissions && !Object.keys(settings.permissions).length) delete settings.permissions;

  const after = `${JSON.stringify(settings, null, 2)}\n`;
  const changed = after !== before && !(uninstall && !before);
  if (changed) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, after);
  }
  return { file, changed };
}

/** Shell command that registers the MCP server with Claude Code for a project. */
export function mcpAddCommand(): string {
  return `claude mcp add contract-rag -- ${runner()} serve`;
}

export const SKILL_TEMPLATE = path.join(repoRoot, 'templates', 'skill', 'SKILL.md');

const skillFile = (projectDir: string) => path.join(projectDir, '.claude', 'skills', 'contract-rag', 'SKILL.md');

/** The skill text for a project: the template with the service names from its `contract-rag.yaml` (or the folder name when there is none). */
function renderSkill(projectDir: string): string {
  const cfgFile = path.join(projectDir, 'contract-rag.yaml');
  // Without a config file loadConfig names the single service after process.cwd(); use the project instead.
  const names = existsSync(cfgFile) ? loadConfig(cfgFile).services.map((s) => s.name) : [path.basename(projectDir)];
  return readFileSync(SKILL_TEMPLATE, 'utf8').replace('{{SERVICES}}', names.map((n) => `- \`${n}\``).join('\n'));
}

/** `missing`: not installed; `stale`: differs from what `install-skill` would write now; `current`: identical. */
export function skillStatus(projectDir: string): 'missing' | 'stale' | 'current' {
  const file = skillFile(projectDir);
  if (!existsSync(file)) return 'missing';
  return readFileSync(file, 'utf8') === renderSkill(projectDir) ? 'current' : 'stale';
}

/** Writes the contract-rag skill into a project's `.claude/skills/contract-rag/`. */
export function installSkill(projectDir: string): { file: string; changed: boolean } {
  const text = renderSkill(projectDir);
  const file = skillFile(projectDir);
  const changed = !existsSync(file) || readFileSync(file, 'utf8') !== text;
  if (changed) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return { file, changed };
}
