import { spawn } from 'node:child_process';
import type { CheckResult, CheckStatus } from '../db/index.js';

export interface CheckCommand {
  name: string;
  /** A string runs through the shell, an array runs the program directly. */
  command: string | string[];
  cwd: string;
  timeoutMs: number;
  /** Regular expression for output lines reported as failures. */
  failurePattern: string;
}

const MAX_FAILURES = 30;
const MAX_LINE = 300;
/** Output kept in memory while a command runs; only the end of it is stored. */
const MAX_BUFFER = 2_000_000;

/** Removes ANSI colour and cursor sequences. */
export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** Distinct output lines that match `pattern`, shortened, at most 30. */
export function failureLines(output: string, pattern: string): string[] {
  const re = new RegExp(pattern);
  const hits = output.split(/\r?\n/).filter((line) => re.test(line)).map((line) => line.trim().slice(0, MAX_LINE));
  return [...new Set(hits)].slice(0, MAX_FAILURES);
}

/** Kills a command together with the processes it started (it leads its own process group). */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** Runs a check and resolves with its result; a failing or missing command is a result, not a rejection. */
export function runCommand(check: CheckCommand, outputChars: number, signal?: AbortSignal): Promise<CheckResult> {
  const startedAt = new Date();
  const start = performance.now();
  return new Promise((resolve) => {
    const options = { cwd: check.cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] };
    const child = typeof check.command === 'string'
      ? spawn(check.command, { ...options, shell: true })
      : spawn(check.command[0]!, check.command.slice(1), options);
    let output = '';
    let timedOut = false;
    let settled = false;
    const collect = (chunk: string) => {
      output += chunk;
      if (output.length > MAX_BUFFER) output = output.slice(-MAX_BUFFER / 2);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, check.timeoutMs);
    const abort = () => killGroup(child.pid);
    signal?.addEventListener('abort', abort, { once: true });

    const finish = (status: CheckStatus, exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const text = stripAnsi(output);
      resolve({
        name: check.name, status, exitCode, startedAt, durationMs: Math.round(performance.now() - start),
        failures: status === 'passed' ? [] : failureLines(text, check.failurePattern),
        output: text.slice(-outputChars),
      });
    };
    child.once('error', (err) => {
      output += `\n${err.message}`;
      finish('error', null);
    });
    child.once('close', (code) => finish(timedOut ? 'timeout' : signal?.aborted ? 'error' : code === 0 ? 'passed' : 'failed', code));
  });
}
