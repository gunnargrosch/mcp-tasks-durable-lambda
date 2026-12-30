/**
 * The time limits of an `export_notes` task, in one place because they must stay in order:
 *
 *   approval wait (24 h)  <  execution timeout (25 h)  <  task ttlMs (26 h)
 *
 * The execution must outlive the approval wait, or Lambda stops it before the timeout result is written. The task record must
 * outlive the execution, so the result is still there to read: Claude Code's docs ask servers to keep a finished result for at
 * least an hour.
 */
export const APPROVAL_TIMEOUT_HOURS = 24;
export const EXECUTION_TIMEOUT_HOURS = APPROVAL_TIMEOUT_HOURS + 1;
export const TASK_TTL_MS = (EXECUTION_TIMEOUT_HOURS + 1) * 3600 * 1000;

/** Claude Code's docs suggest 10 to 30 seconds for a job that runs longer than a minute. */
export const POLL_INTERVAL_MS = 10_000;
