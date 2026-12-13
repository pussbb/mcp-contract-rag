/** Error logging to stderr (stdout carries the MCP protocol). */

type WithDetail = Error & { cause?: unknown; code?: unknown; errors?: unknown };

/**
 * One line that says what really failed. Node's `fetch failed` hides the reason in `error.cause`
 * (e.g. `connect ECONNREFUSED 127.0.0.1:1234`), and an AggregateError lists one error per address tried.
 */
export function describeError(err: unknown, depth = 0): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as WithDetail;
  const code = typeof e.code === 'string' && !e.message.includes(e.code) ? ` [${e.code}]` : '';
  let text = `${e.message || e.name}${code}`;
  if (depth < 4) {
    if (Array.isArray(e.errors) && e.errors.length) text += ` (${e.errors.map((x) => describeError(x, depth + 1)).join('; ')})`;
    else if (e.cause !== undefined) text += ` (cause: ${describeError(e.cause, depth + 1)})`;
  }
  return text;
}

/** Logs `context: reason`, plus the stack of an unexpected error when `stack` is true. */
export function logError(context: string, err: unknown, stack = false): void {
  console.error(`${new Date().toISOString()} [contract-rag] ${context}: ${describeError(err)}`);
  if (stack && err instanceof Error && err.stack) console.error(err.stack);
}
