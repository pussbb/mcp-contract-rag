import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root. Works from `src/` (tsx) and from `dist/` (compiled), which sit at the same depth. */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Non-TypeScript assets always live in the source tree; `dist/` holds only compiled JS. */
export const srcPath = (...parts: string[]): string => path.join(repoRoot, 'src', ...parts);
export const databasePath = (...parts: string[]): string => path.join(repoRoot, 'database', ...parts);
