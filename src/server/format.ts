/** Compact JSON (no indentation) without null fields: fewer tokens per result. */
export const compact = (value: unknown): string => JSON.stringify(value, (_k, v) => (v === null ? undefined : v));

export const reply = (value: unknown): { content: { type: 'text'; text: string }[] } => ({ content: [{ type: 'text', text: compact(value) }] });

/** Wraps a list that hit its row cap, so the agent knows it is incomplete and narrows the query. */
export const capped = <T>(rows: T[], max: number): T[] | { truncated: true; max: number; results: T[] } =>
  rows.length >= max ? { truncated: true, max, results: rows } : rows;
