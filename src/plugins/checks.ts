import type pg from 'pg';
import { z } from 'zod';
import { config } from '../config.js';
import { latestCheckResults, recordCheckResult, type CheckResult } from '../db/index.js';
import { logError } from '../log.js';
import { runCommand } from './run-command.js';
import type { Plugin } from './types.js';

type Commands = typeof config.checks.commands;

/** Runs a configured check, stores the result and returns it. A result that cannot be stored is still returned. */
export async function runAndRecord(pool: pg.Pool, name: string, signal?: AbortSignal, commands: Commands = config.checks.commands): Promise<CheckResult> {
  const check = commands.find((c) => c.name === name);
  if (!check) throw new Error(`Unknown check "${name}". Configured checks: ${commands.map((c) => c.name).join(', ') || '(none)'}`);
  const result = await runCommand(check, config.checks.outputChars, signal);
  if (!signal?.aborted) await recordCheckResult(pool, result).catch((err) => logError(`check ${name}: result not stored`, err));
  return result;
}

/** What the agent sees: the output only when the check did not pass, because that is when it is needed. */
const summarize = ({ output, failures, ...rest }: CheckResult) => ({
  ...rest,
  ...(rest.status === 'passed' ? {} : { failures, output }),
});

/** `run_check` and `check_results`: the project's own test, lint and build commands, by name, with stored results. */
export function checksPlugin(pool: pg.Pool, commands: Commands = config.checks.commands, waitMs = config.checks.waitMs): Plugin {
  const names = commands.map((c) => c.name);
  const running = new Map<string, Promise<CheckResult>>();
  const stop = new AbortController();
  const list = commands.map((c) => `${c.name}${c.description ? ` (${c.description})` : ''}`).join(', ');
  const nameSchema = z.enum(names as [string, ...string[]]);

  /** Starts a check, or joins the run already in progress. */
  const start = (name: string): Promise<CheckResult> => {
    const active = running.get(name);
    if (active) return active;
    const run = runAndRecord(pool, name, stop.signal, commands).finally(() => running.delete(name));
    run.catch((err) => logError(`check ${name} failed to run`, err)); // the caller may have stopped waiting
    running.set(name, run);
    return run;
  };

  return {
    name: 'checks',
    instructions: `- run or look up this project's checks (${names.join(', ')}): check_results for the last stored result, run_check to run one now`,
    tools: [
      {
        name: 'run_check',
        title: 'Run a project check',
        description: `Runs one of the project's configured commands and stores the result: ${list}. Returns status, failing lines and the end of the output. A run longer than ${Math.round(waitMs / 1000)} s returns \`running\`: read it later with check_results.`,
        inputSchema: z.object({ name: nameSchema.describe('Check to run') }),
        run: async ({ name }: { name: string }) => {
          let timer: NodeJS.Timeout | undefined;
          const wait = new Promise<null>((resolve) => (timer = setTimeout(resolve, waitMs, null)));
          const result = await Promise.race([start(name), wait]).finally(() => clearTimeout(timer));
          return result ? summarize(result) : { name, status: 'running', hint: 'Still running. Call check_results with this name later.' };
        },
      },
      {
        name: 'check_results',
        title: 'Last check results',
        description: 'Use BEFORE re-running tests or lint: the last stored result of each project check, without running anything. `outdated` means an indexed file changed since that run. With `name`, one check with its output.',
        inputSchema: z.object({ name: nameSchema.optional().describe('Only this check, with output') }),
        readOnly: true,
        needsIndex: true,
        run: async ({ name }: { name?: string }) => {
          const wanted = name ? [name] : names;
          const stored = new Map((await latestCheckResults(pool, wanted)).map((r) => [r.name, r]));
          return wanted.map((n) => {
            const last = stored.get(n);
            const state = running.has(n) ? { running: true } : {};
            if (!last) return { name: n, ...(running.has(n) ? { status: 'running' } : { status: 'never run' }) };
            const { output, ...summary } = summarize(last) as ReturnType<typeof summarize> & { output?: string };
            return { ...summary, ...state, ...(name && output ? { output } : {}) };
          });
        },
      },
    ],
    close: () => stop.abort(),
  };
}
