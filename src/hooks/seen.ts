import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

/** The hints directory must be a real directory owned by this user, never a link or another user's folder. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(`unsafe hints directory: ${dir}`);
}

/** Opens without following a symlink at the final path component. */
const openNoFollow = (file: string, flags: number, mode?: number): number =>
  openSync(file, flags | (constants.O_NOFOLLOW ?? 0), mode);

function readNoFollow(file: string): string {
  const fd = openNoFollow(file, constants.O_RDONLY);
  try {
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writeNoFollow(file: string, text: string): void {
  const fd = openNoFollow(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * Returns the keys not yet shown in this session and records them, so a hook does not repeat the
 * same hint on every prompt or Grep. Without a session id nothing is remembered. Any file error
 * means "show everything": a hint is cheap, a lost hint is not.
 */
export function unseen(sessionId: string | undefined, keys: string[], dir: string = path.join(tmpdir(), 'contract-rag-hints')): string[] {
  if (!sessionId) return keys;
  const file = path.join(dir, `${safe(sessionId)}.json`);
  try {
    let seen: string[] = [];
    try {
      seen = JSON.parse(readNoFollow(file)) as string[];
    } catch {
      // first call of the session
    }
    const have = new Set(seen);
    const fresh = keys.filter((k) => !have.has(k));
    if (fresh.length) {
      privateDir(dir);
      writeNoFollow(file, JSON.stringify([...seen, ...fresh].slice(-500)));
    }
    return fresh;
  } catch {
    return keys;
  }
}
