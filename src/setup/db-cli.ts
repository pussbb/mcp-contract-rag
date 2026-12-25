import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { repoRoot } from '../paths.js';
import { PACKAGE } from './launcher.js';

/** `contract-rag db <up|down>`: the bundled PostgreSQL. One container and volume serve every project; each has its own schema. */
export function runDbCli(action: string | undefined): void {
  const steps: Record<string, string[]> = { up: ['up', '-d', '--wait', 'postgres'], down: ['stop', 'postgres'] };
  const step = steps[action ?? ''];
  if (!step) {
    console.error('Usage: contract-rag db <up|down>   (down keeps the data)');
    process.exitCode = 1;
    return;
  }
  const { status, error } = spawnSync('docker', ['compose', '-p', PACKAGE, '-f', path.join(repoRoot, 'docker-compose.yml'), ...step], { stdio: 'inherit' });
  if (error) console.error(`Could not run docker (${error.message}). Install Docker, or set database.url to a PostgreSQL of your own.`);
  process.exitCode = status ?? 1;
}
