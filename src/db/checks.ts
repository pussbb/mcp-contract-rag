import type pg from 'pg';

export type CheckStatus = 'passed' | 'failed' | 'timeout' | 'error';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  exitCode: number | null;
  startedAt: Date;
  durationMs: number;
  /** Output lines that look like failures. */
  failures: string[];
  /** End of the combined stdout and stderr. */
  output: string;
}

export interface StoredCheckResult extends CheckResult {
  /** An indexed source file changed after the run started, so the result may no longer hold. */
  outdated: boolean;
}

/** Runs kept per check. */
const KEEP_RUNS = 20;

/** Stores a run and drops all but the newest runs of that check. */
export async function recordCheckResult(pool: pg.Pool, r: CheckResult): Promise<void> {
  // PostgreSQL text cannot hold NUL bytes, and a command may print anything.
  const clean = (s: string) => s.replaceAll('\0', '');
  await pool.query(
    `INSERT INTO codebase_check_runs (check_name, status, exit_code, started_at, duration_ms, failures, output)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7)`,
    [r.name, r.status, r.exitCode, r.startedAt, r.durationMs, r.failures.map(clean), clean(r.output)],
  );
  await pool.query(
    `DELETE FROM codebase_check_runs
      WHERE check_name = $1 AND id NOT IN (SELECT id FROM codebase_check_runs WHERE check_name = $1 ORDER BY started_at DESC, id DESC LIMIT $2)`,
    [r.name, KEEP_RUNS],
  );
}

/** The newest run of each check in `names`; checks that never ran are absent. */
export async function latestCheckResults(pool: pg.Pool, names: string[]): Promise<StoredCheckResult[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (check_name) check_name AS name, status, exit_code AS "exitCode", started_at AS "startedAt",
            duration_ms AS "durationMs", failures, output,
            EXISTS (SELECT 1 FROM codebase_files f WHERE f.updated_at > started_at) AS outdated
       FROM codebase_check_runs
      WHERE check_name = ANY($1::text[])
      ORDER BY check_name, started_at DESC, id DESC`,
    [names],
  );
  return rows;
}
