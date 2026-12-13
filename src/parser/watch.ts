import { existsSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { ServiceConfig } from '../config.js';
import { config } from '../config.js';
import { logError } from '../log.js';
import { isTranslationFile, TRANSLATION_EXTENSIONS } from './translations.js';
import { GRAPHQL_EXTENSIONS, isGraphqlFile } from './graphql.js';

/**
 * Runs `fn` once after calls stop for `waitMs`, and never twice at the same time: a call that
 * arrives while `fn` runs schedules exactly one more run afterwards. Timers are injectable for tests.
 */
export function createDebounced(
  fn: () => Promise<void>,
  waitMs: number,
  timers: { set: (cb: () => void, ms: number) => unknown; clear: (t: unknown) => void } = {
    set: (cb, ms) => setTimeout(cb, ms),
    clear: (t) => clearTimeout(t as NodeJS.Timeout),
  },
): () => void {
  let timer: unknown;
  let running = false;
  let again = false;
  const run = async (): Promise<void> => {
    running = true;
    try {
      await fn();
    } finally {
      running = false;
      if (again) {
        again = false;
        trigger();
      }
    }
  };
  const trigger = (): void => {
    if (running) {
      again = true;
      return;
    }
    if (timer !== undefined) timers.clear(timer);
    timer = timers.set(() => {
      timer = undefined;
      void run();
    }, waitMs);
  };
  return trigger;
}

/** True when a changed path (relative to the service root) is inside an ignored directory or is not a source or doc file. */
export function isRelevantChange(rel: string, ignoreDirs: string[]): boolean {
  const parts = rel.split(path.sep);
  const ignored = new Set([...config.ignore.dirs, ...ignoreDirs]);
  if (parts.slice(0, -1).some((p) => ignored.has(p))) return false;
  const ext = path.extname(rel).toLowerCase();
  if (GRAPHQL_EXTENSIONS.includes(ext)) return isGraphqlFile(rel.split(path.sep).join('/'));
  if (TRANSLATION_EXTENSIONS.includes(ext)) return isTranslationFile(rel.split(path.sep).join('/'));
  const known = [...Object.values(config.languages).flatMap((l) => l.extensions), ...config.docs.extensions];
  return known.includes(ext);
}

/**
 * Watches each service root and its `docsDirs` / `graphqlDirs`, and calls `onChange(service)` (debounced per service) when a relevant
 * file changes. Returns a function that stops all watchers.
 */
export function watchServices(services: ServiceConfig[], onChange: (service: ServiceConfig) => Promise<void>, debounceMs = 500): () => void {
  const watchers: FSWatcher[] = [];
  for (const service of services) {
    const trigger = createDebounced(() => onChange(service), debounceMs);
    // The root plus the service's extra docs folders (a missing one is skipped: fs.watch would throw).
    for (const dir of [service.root, ...service.docsDirs.filter((d) => existsSync(d)), ...service.graphqlDirs.filter((d) => existsSync(d))]) {
      const watcher = watch(dir, { recursive: true }, (_event, filename) => {
        if (filename && isRelevantChange(filename.toString(), service.ignoreDirs)) trigger();
      });
      watcher.on('error', (err) => logError(`[watch] ${service.name}: watching ${dir} failed`, err));
      watchers.push(watcher);
    }
  }
  return () => watchers.forEach((w) => w.close());
}
