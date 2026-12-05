import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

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
      seen = JSON.parse(readFileSync(file, 'utf8')) as string[];
    } catch {
      // first call of the session
    }
    const have = new Set(seen);
    const fresh = keys.filter((k) => !have.has(k));
    if (fresh.length) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify([...seen, ...fresh].slice(-500)));
    }
    return fresh;
  } catch {
    return keys;
  }
}
