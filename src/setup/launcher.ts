import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { repoRoot } from '../paths.js';
import { version } from '../version.js';

export const PACKAGE = 'mcp-contract-rag';

/** How a project starts contract-rag. */
export interface Launcher {
  /** `local`: installed in the project's node_modules; `npx`: running from the npx cache; `checkout`: anything else, absolute paths. */
  kind: 'local' | 'npx' | 'checkout';
  /** What npx was asked to run (`mcp-contract-rag@1.2.3`, `github:owner/repo`), for `npx` only. */
  spec?: string;
}

/** The project's own copy wins, so its settings can be committed and shared. */
export function detectLauncher(projectDir: string, root = repoRoot): Launcher {
  if (existsSync(path.join(projectDir, 'node_modules', PACKAGE, 'dist', 'cli.js'))) return { kind: 'local' };
  if (root.split(path.sep).includes('_npx')) return { kind: 'npx', spec: npxSpec(root) };
  return { kind: 'checkout' };
}

/** npm records the requested package in the cache folder's package.json; a bare name is pinned to the running version. */
function npxSpec(root: string): string {
  const pinned = `${PACKAGE}@${version}`;
  try {
    const manifest = JSON.parse(readFileSync(path.resolve(root, '..', '..', 'package.json'), 'utf8')) as { _npx?: { packages?: string[] } };
    const spec = manifest._npx?.packages?.[0];
    return !spec || spec === PACKAGE ? pinned : spec;
  } catch {
    return pinned;
  }
}

/** Program and arguments for `.mcp.json`; null for a checkout, whose absolute paths do not belong in a shared file. */
export function mcpServerEntry(launcher: Launcher): { command: string; args: string[] } | null {
  // --no-install: when the package is missing, fail instead of fetching whatever is called `contract-rag` on the registry.
  if (launcher.kind === 'local') return { command: 'npx', args: ['--no-install', 'contract-rag', 'serve'] };
  if (launcher.kind === 'npx') return { command: 'npx', args: ['-y', launcher.spec!, 'serve'] };
  return null;
}
