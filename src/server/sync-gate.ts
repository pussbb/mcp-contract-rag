import { describeError } from '../log.js';
/**
 * Keeps the index fresh from inside the long-lived server: `ensureFresh()` runs `sync` unless one
 * finished less than `minIntervalMs` ago, and concurrent callers share one in-flight run. A failed
 * sync is logged and never fails the tool call (the index is then merely as old as the last sync).
 */
export function createSyncGate(
  sync: () => Promise<void>,
  minIntervalMs: () => number,
  now: () => number = Date.now,
  log: (message: string) => void = (m) => console.error(m),
): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let lastDone = -Infinity;
  return () => {
    if (inFlight) return inFlight;
    if (now() - lastDone < minIntervalMs()) return Promise.resolve();
    inFlight = sync()
      .catch((err: unknown) => log(`[contract-rag sync] skipped: ${describeError(err)}`))
      .finally(() => {
        lastDone = now();
        inFlight = null;
      });
    return inFlight;
  };
}
