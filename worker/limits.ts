/**
 * Time and size limits for one build job. Kept in one place because the
 * stale-job threshold only makes sense relative to how long a live job can run.
 */

const MINUTE = 60_000

/** Default timeout for each git command (see `run()` in process-job.ts). */
export const GIT_TIMEOUT_MS = 2 * MINUTE

/**
 * Upper bound on git commands a single job runs. The implement path is the
 * longest: clone, remote set-url, 2x config, up to 2 for default-branch
 * resolution, checkout, diff, ls-files, add, staged-set check, commit, push.
 * Keep in sync with process-job.ts when adding git steps.
 */
export const MAX_GIT_COMMANDS_PER_JOB = 13

/** One overall budget for the Claude step: first attempt + backoff + retry. */
export const CLAUDE_BUDGET_MS = 30 * MINUTE

/** A retry is only worth starting if at least this much of the budget is left. */
export const CLAUDE_MIN_RETRY_BUDGET_MS = 5 * MINUTE

/** Pause before retrying a transient Claude failure (counted against the budget). */
export const CLAUDE_RETRY_BACKOFF_MS = 15_000

/** Timeout for the GitHub "create pull request" API call. */
export const PR_REQUEST_TIMEOUT_MS = MINUTE

/**
 * Worst case for a job that is still alive: every git command runs right up
 * to its timeout, Claude uses its whole budget, and the PR call nearly times
 * out. 13 x 2 + 30 + 1 = 57 minutes. Real jobs finish far sooner.
 */
export const MAX_JOB_DURATION_MS =
  MAX_GIT_COMMANDS_PER_JOB * GIT_TIMEOUT_MS + CLAUDE_BUDGET_MS + PR_REQUEST_TIMEOUT_MS

/**
 * A job `running` for longer than this is treated as abandoned by a crashed
 * worker. Must stay comfortably above MAX_JOB_DURATION_MS so recovery never
 * races a job that is still being worked on.
 */
export const STALE_JOB_THRESHOLD_MS = 75 * MINUTE
