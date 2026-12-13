import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { logError } from '../log.js';
import type { DocRecord, StoredDoc } from '../db/docs.js';

const DOC_EXTENSIONS = config.docs.extensions;
const MAX_CONTENT_LENGTH = config.docs.maxContentLength;

/** Return existing documents whose content hash has changed. */
export function getChangedDocPaths(paths: string[], stored: ReadonlyMap<string, StoredDoc>, hashes: ReadonlyMap<string, string>): string[] {
  return paths.filter((rel) => {
    const previous = stored.get(rel);
    return previous !== undefined && previous.hash !== hashes.get(rel);
  });
}

/** Detect document language from file extension. */
export function detectLanguage(file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.rst') return 'rst';
  if (ext === '.txt') return 'text';
  return 'unknown';
}

/**
 * Folder multiplier from the configured patterns (case-insensitive substring). A pattern matches the stored
 * path (relative to the service root) or the absolute path, so it works for docs outside the root too.
 */
export function getFolderMultiplier(relPath: string, absPath: string, folders = config.docs.folders): number {
  const candidates = [relPath, absPath.split(path.sep).join('/')].map((p) => p.toLowerCase());
  for (const folder of folders) {
    if (!folder.enabled) continue;
    const pattern = folder.path.toLowerCase();
    if (candidates.some((p) => p.includes(pattern))) return folder.multiplier;
  }
  return 1;
}

/** Walk a directory and find all documentation files. */
export async function crawlDocs(root: string, extraIgnoreDirs: string[] = []): Promise<string[]> {
  const ignored = new Set([...config.ignore.dirs, ...extraIgnoreDirs]);
  const files: string[] = [];

  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) await walk(path.join(dir, entry.name));
      } else if (entry.isFile() && DOC_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) {
        files.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
      }
    }
  }

  await walk(root);
  return files.sort();
}

/** Extract document content for indexing. */
export async function extractDoc(root: string, relPath: string): Promise<DocRecord | null> {
  const abs = path.join(root, relPath);
  const st = await stat(abs);
  const content = await readFile(abs, 'utf8');

  // Skip files that are too large
  if (content.length > MAX_CONTENT_LENGTH) {
    console.error(`[contract-rag] doc skipped: ${relPath} is ${content.length} characters, over docs.maxContentLength (${MAX_CONTENT_LENGTH})`);
    return null;
  }

  return {
    service: '', // Will be set by caller
    path: relPath,
    name: path.basename(relPath),
    hash: createHash('md5').update(content).digest('hex'),
    content,
    language: detectLanguage(relPath),
    size: st.size,
    mtime: Math.floor(st.mtimeMs),
    folderMultiplier: getFolderMultiplier(relPath, abs),
  };
}

/** Extract multiple documents in parallel. */
export async function extractDocs(root: string, relPaths: string[]): Promise<DocRecord[]> {
  const results = await Promise.all(
    relPaths.map((rel) => extractDoc(root, rel).catch((err: unknown) => (logError(`doc skipped: ${rel}`, err), null))),
  );
  return results.filter((r): r is DocRecord => r !== null);
}
