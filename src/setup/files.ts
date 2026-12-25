import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Writes `text` when it differs from the file; returns whether it did. */
export function writeIfChanged(file: string, text: string): boolean {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return true;
}

/** Adds `name` to the folder's .gitignore unless a line already lists it. */
export function ensureIgnored(dir: string, name: string): boolean {
  const file = path.join(dir, '.gitignore');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (before.split(/\r?\n/).some((line) => line.trim().replace(/^\//, '') === name)) return false;
  return writeIfChanged(file, `${before}${before && !before.endsWith('\n') ? '\n' : ''}${name}\n`);
}
