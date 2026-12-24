import type { ExecFileSyncOptions } from 'child_process'
import { CLAUDE_BUDGET_MS, CLAUDE_MIN_RETRY_BUDGET_MS, CLAUDE_RETRY_BACKOFF_MS } from './limits'

export type ClaudeMode = 'implement' | 'scan'

/**
 * Worker constraints for the Claude run. Passed with `--append-system-prompt`
 * so nothing has to be written into the customer's work tree (a CLAUDE.md
 * there would overwrite theirs and end up in the pull request).
 */
export const IMPLEMENT_CONSTRAINTS = `# Worker Constraints
- Do NOT run npm install, npm ci, or any package manager install commands
- Do NOT run the dev server or build commands
- Focus only on editing source files to implement the requested changes
- Dependencies are already installed
- Make minimal, focused changes
- If the repository has a CLAUDE.md or AGENTS.md, read it first and follow its coding conventions
- Never create or modify anything under .git/ or .claude/
`

export const SCAN_CONSTRAINTS = `# Worker Constraints
- Do NOT run npm install or any package manager commands
- Do NOT modify any files — this is a read-only scan
- Focus on reading and analyzing the codebase
`

const MODE_CONFIG: Record<ClaudeMode, { constraints: string; allowedTools: string }> = {
  implement: { constraints: IMPLEMENT_CONSTRAINTS, allowedTools: 'Edit,Write,Read,Glob,Grep' },
  scan: { constraints: SCAN_CONSTRAINTS, allowedTools: 'Read,Glob,Grep' },
}

export function buildClaudeArgs(mode: ClaudeMode, prompt: string): string[] {
  const { constraints, allowedTools } = MODE_CONFIG[mode]
  return [
    '-p',
    prompt,
    '--append-system-prompt',
    constraints,
    // The clone is untrusted and -p mode skips the workspace trust prompt, so
    // do not load its .claude/settings*.json (hooks are shell commands) or
    // its .mcp.json servers.
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    '--allowedTools',
    allowedTools,
    '--output-format',
    'text',
  ]
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/**
 * A process environment. Not NodeJS.ProcessEnv: the worker is also type-checked
 * from the app's tsconfig, where Next.js makes NODE_ENV a required key.
 */
export type Env = Record<string, string | undefined>

/** Worker secrets the Claude process never needs. */
const SECRET_ENV_NAMES = new Set([
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_JWT_SECRET',
  'SUPABASE_DB_PASSWORD',
  'DATABASE_URL',
  'TOKEN_ENCRYPTION_KEY',
  'CRON_SECRET',
])

/** Catches cron/webhook/client secrets under names this file does not list. */
const SECRET_ENV_PATTERNS = [/SECRET/i, /SERVICE_ROLE/i, /ENCRYPTION_KEY/i, /WEBHOOK/i]

/** The CLI's own configuration and credentials are never stripped. */
const KEEP_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_']

/**
 * Environment for the `claude` child process: the worker's environment minus
 * its own secrets. Claude reads untrusted repository content, so it should
 * not be able to see the service-role key, the token-encryption key or the
 * cron/webhook secrets.
 */
export function buildClaudeEnv(env: Env): Env {
  const childEnv: Env = {}
  for (const [name, value] of Object.entries(env)) {
    const keep = KEEP_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
    const secret = SECRET_ENV_NAMES.has(name) || SECRET_ENV_PATTERNS.some((pattern) => pattern.test(name))
    if (keep || !secret) childEnv[name] = value
  }
  return childEnv
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

export type ClaudeFailureKind = 'timeout' | 'transient' | 'fatal'

interface ExecFailure {
  code?: unknown
  status?: unknown
  signal?: unknown
  stdout?: unknown
  stderr?: unknown
  message?: unknown
}

/** Auth/billing/request problems: a second run would fail the same way. */
const FATAL_OUTPUT =
  /invalid api key|authentication_error|permission_error|invalid_request_error|credit balance|please run \/login|not logged in|api error:? \(?40[0134]\b/i

/** Overload, rate limiting and connection problems: worth one more try. */
const TRANSIENT_OUTPUT =
  /overloaded|rate.?limit|api error:? \(?(429|5\d\d)\b|internal server error|service unavailable|bad gateway|gateway time-?out|connection error|request timed out|socket hang up|fetch failed|network error|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE/i

function outputOf(failure: ExecFailure): string {
  const stderr = typeof failure.stderr === 'string' ? failure.stderr : ''
  const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
  return `${stderr}\n${stdout}`.trim()
}

export function classifyClaudeFailure(err: unknown): ClaudeFailureKind {
  if (typeof err !== 'object' || err === null) return 'fatal'
  const failure = err as ExecFailure

  // Spawn-level errors (execFileSync sets `code`): our own timeout, the
  // output buffer overflowing, a missing binary. Only checked here so an
  // "ETIMEDOUT" printed by the CLI about its network is not mistaken for ours.
  if (typeof failure.code === 'string') return failure.code === 'ETIMEDOUT' ? 'timeout' : 'fatal'

  // Killed by a signal (e.g. the OOM killer): running it again will not help.
  if (typeof failure.status !== 'number') return 'fatal'

  const output = outputOf(failure)
  if (FATAL_OUTPUT.test(output)) return 'fatal'
  return TRANSIENT_OUTPUT.test(output) ? 'transient' : 'fatal'
}

/**
 * Error for the job record. Deliberately not execFileSync's own message,
 * which is "Command failed: claude -p <entire prompt> ...".
 */
function describeClaudeFailure(err: unknown, kind: ClaudeFailureKind, elapsedMs: number): Error {
  if (kind === 'timeout') {
    return new Error(`Claude Code timed out after ${Math.round(elapsedMs / 60_000)} minutes`)
  }
  const failure = (typeof err === 'object' && err !== null ? err : {}) as ExecFailure
  if (failure.code === 'ENOBUFS') {
    return new Error('Claude Code produced more output than the worker can buffer')
  }
  const how =
    typeof failure.code === 'string'
      ? failure.code
      : typeof failure.status === 'number'
        ? `exit status ${failure.status}`
        : `signal ${String(failure.signal ?? 'unknown')}`
  const detail = outputOf(failure).slice(-1000)
  return new Error(`Claude Code failed (${how})${detail ? `: ${detail}` : ''}`)
}

// ---------------------------------------------------------------------------
// Invocation
// ---------------------------------------------------------------------------

/** execFileSync's 1 MB default turns a long transcript into an ENOBUFS failure. */
export const CLAUDE_MAX_BUFFER_BYTES = 32 * 1024 * 1024

/** Synchronous process runner (the worker's `run()`); returns stdout, throws like execFileSync. */
export type SpawnSyncFn = (cmd: string, args: string[], opts: ExecFileSyncOptions) => string

export interface RunClaudeOptions {
  mode: ClaudeMode
  prompt: string
  cwd: string
  spawn: SpawnSyncFn
  env?: Env
  budgetMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (message: string) => void
}

/**
 * Run Claude Code for a job within one overall time budget.
 *
 * A transient failure (API overload, rate limit, dropped connection) gets
 * exactly one retry with the same prompt, and only if enough of the budget is
 * left; the retry's timeout is whatever remains. Timeouts, auth errors and
 * other non-zero exits are not retried.
 */
export async function runClaude(options: RunClaudeOptions): Promise<string> {
  const {
    mode,
    prompt,
    cwd,
    spawn,
    env = process.env,
    budgetMs = CLAUDE_BUDGET_MS,
    now = Date.now,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    log = (message: string) => console.log(message),
  } = options

  const args = buildClaudeArgs(mode, prompt)
  const childEnv = buildClaudeEnv(env)
  const startedAt = now()
  const attempt = (timeoutMs: number) =>
    spawn('claude', args, {
      cwd,
      env: childEnv as NodeJS.ProcessEnv,
      timeout: timeoutMs,
      // SIGKILL so a child that ignores SIGTERM cannot outlive the budget.
      killSignal: 'SIGKILL',
      maxBuffer: CLAUDE_MAX_BUFFER_BYTES,
    })

  try {
    return attempt(budgetMs)
  } catch (err) {
    const kind = classifyClaudeFailure(err)
    const failure = describeClaudeFailure(err, kind, now() - startedAt)
    const remainingAfterBackoff = budgetMs - (now() - startedAt) - CLAUDE_RETRY_BACKOFF_MS
    if (kind !== 'transient' || remainingAfterBackoff < CLAUDE_MIN_RETRY_BUDGET_MS) throw failure

    log(`[worker] Claude Code hit a transient failure, retrying once: ${failure.message.slice(0, 300)}`)
    await sleep(CLAUDE_RETRY_BACKOFF_MS)
  }

  const retryTimeoutMs = budgetMs - (now() - startedAt)
  try {
    return attempt(retryTimeoutMs)
  } catch (err) {
    throw describeClaudeFailure(err, classifyClaudeFailure(err), now() - startedAt)
  }
}
