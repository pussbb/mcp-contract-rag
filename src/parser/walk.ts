import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

/** Every file under `root` as a sorted relative posix path, skipping `ignore.dirs` and `extraIgnoreDirs`. */
export async function walkFiles(root: string, extraIgnoreDirs: string[] = []): Promise<string[]> {
  const ignored = new Set([...config.ignore.dirs, ...extraIgnoreDirs]);
  const files: string[] = [];

  async function walk(dir: string, prefix: string): Promise<void> {
    const subdirs: Promise<void>[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) subdirs.push(walk(path.join(dir, entry.name), `${prefix}${entry.name}/`));
      } else if (entry.isFile()) {
        files.push(prefix + entry.name);
      }
    }
    await Promise.all(subdirs);
  }

  await walk(root, '');
  return files.sort();
}
