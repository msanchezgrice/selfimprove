import { describe, expect, it } from 'vitest'

import {
  CLAUDE_MAX_BUFFER_BYTES,
  buildClaudeArgs,
  buildClaudeEnv,
  classifyClaudeFailure,
  runClaude,
} from '../../worker/claude-invocation'
import { CLAUDE_BUDGET_MS, CLAUDE_MIN_RETRY_BUDGET_MS, CLAUDE_RETRY_BACKOFF_MS } from '../../worker/limits'

const MIN = 60_000
const PROMPT = 'Add a dark mode toggle to the settings page. UNIQUE-PROMPT-MARKER'

/** Error shaped like execFileSync's "non-zero exit" failure. */
function exitError(stderr: string, { status = 1, stdout = '' } = {}) {
  return Object.assign(new Error(`Command failed: claude -p ${PROMPT}\n${stderr}`), {
    status,
    signal: null,
    stderr,
    stdout,
  })
}

/** Error shaped like execFileSync's spawn-level failure (timeout, buffer overflow, missing binary). */
function spawnError(code: string, signal: string | null = 'SIGKILL') {
  return Object.assign(new Error(`spawnSync claude ${code}`), { code, status: null, signal })
}

type Step = { tookMs: number; output?: string; error?: Error }

/** Scripted stand-in for the synchronous process runner, with a controllable clock. */
function harness(steps: Step[]) {
  let clock = 1_000_000
  const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = []
  const sleeps: number[] = []
  const spawn = (cmd: string, args: string[], opts: object): string => {
    const step = steps[calls.length]
    calls.push({ cmd, args, opts: opts as Record<string, unknown> })
    if (!step) throw new Error('unexpected extra claude invocation')
    clock += step.tookMs
    if (step.error) throw step.error
    return step.output ?? ''
  }
  const run = (overrides: Partial<Parameters<typeof runClaude>[0]> = {}) =>
    runClaude({
      mode: 'implement',
      prompt: PROMPT,
      cwd: '/tmp/work',
      spawn,
      env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-x', SUPABASE_SERVICE_ROLE_KEY: 'service-role' },
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        clock += ms
      },
      log: () => {},
      ...overrides,
    })
  return { run, calls, sleeps }
}

describe('buildClaudeArgs', () => {
  it('passes the prompt via argv and the constraints via --append-system-prompt (implement)', () => {
    const args = buildClaudeArgs('implement', PROMPT)

    expect(args.slice(0, 2)).toEqual(['-p', PROMPT])
    const constraints = args[args.indexOf('--append-system-prompt') + 1]
    expect(args).toContain('--append-system-prompt')
    expect(constraints).toMatch(/Do NOT run npm install/)
    expect(constraints).toMatch(/Do NOT run the dev server or build commands/)
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Edit,Write,Read,Glob,Grep')
    expect(args[args.indexOf('--output-format') + 1]).toBe('text')
  })

  it('keeps the scan read-only: no write tools, read-only constraints', () => {
    const args = buildClaudeArgs('scan', PROMPT)

    expect(args.slice(0, 2)).toEqual(['-p', PROMPT])
    const constraints = args[args.indexOf('--append-system-prompt') + 1]
    expect(constraints).toMatch(/read-only scan/)
    expect(constraints).toMatch(/Do NOT modify any files/)
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Glob,Grep')
  })
})

describe('buildClaudeEnv', () => {
  const workerEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/worker',
    NODE_ENV: 'production',
    ANTHROPIC_API_KEY: 'sk-ant-api-key',
    ANTHROPIC_BASE_URL: 'https://example.invalid',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
    SUPABASE_URL: 'https://x.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role',
    TOKEN_ENCRYPTION_KEY: 'aabbcc',
    CRON_SECRET: 'cron',
    IMPLEMENT_WEBHOOK_SECRET: 'whsec-implement',
    STRIPE_WEBHOOK_SECRET: 'whsec-stripe',
    STRIPE_SECRET_KEY: 'sk_live',
    GITHUB_APP_CLIENT_SECRET: 'gh-secret',
    SUPABASE_JWT_SECRET: 'jwt',
    DATABASE_URL: 'postgres://user:pw@host/db',
  }

  it('strips worker secrets from the environment handed to the Claude process', () => {
    const env = buildClaudeEnv(workerEnv)

    for (const name of [
      'SUPABASE_SERVICE_ROLE_KEY',
      'TOKEN_ENCRYPTION_KEY',
      'CRON_SECRET',
      'IMPLEMENT_WEBHOOK_SECRET',
      'STRIPE_WEBHOOK_SECRET',
      'STRIPE_SECRET_KEY',
      'GITHUB_APP_CLIENT_SECRET',
      'SUPABASE_JWT_SECRET',
      'DATABASE_URL',
    ]) {
      expect(env, name).not.toHaveProperty(name)
    }
  })

  it('keeps what the CLI needs to run and authenticate', () => {
    const env = buildClaudeEnv(workerEnv)

    expect(env.PATH).toBe('/usr/local/bin:/usr/bin')
    expect(env.HOME).toBe('/home/worker')
    expect(env.NODE_ENV).toBe('production')
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-api-key')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://example.invalid')
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-token')
  })

  it('never strips ANTHROPIC_/CLAUDE_ variables, even secret-looking ones', () => {
    const env = buildClaudeEnv({ ANTHROPIC_WEBHOOK_SECRET: 'a', CLAUDE_CODE_CLIENT_SECRET: 'b' })
    expect(env).toEqual({ ANTHROPIC_WEBHOOK_SECRET: 'a', CLAUDE_CODE_CLIENT_SECRET: 'b' })
  })

  it('does not mutate the environment it was given', () => {
    const source = { ...workerEnv }
    buildClaudeEnv(source)
    expect(source).toEqual(workerEnv)
  })
})

describe('classifyClaudeFailure', () => {
  it('treats a spawn-level timeout as a timeout, never as transient', () => {
    expect(classifyClaudeFailure(spawnError('ETIMEDOUT'))).toBe('timeout')
  })

  it('treats API overload, rate limiting and connection drops as transient', () => {
    expect(classifyClaudeFailure(exitError('API Error: 529 {"type":"overloaded_error"}'))).toBe('transient')
    expect(classifyClaudeFailure(exitError('API Error: 429 rate_limit_error'))).toBe('transient')
    expect(classifyClaudeFailure(exitError('API Error: 503 Service Unavailable'))).toBe('transient')
    expect(classifyClaudeFailure(exitError('request failed: read ECONNRESET'))).toBe('transient')
    expect(classifyClaudeFailure(exitError('', { stdout: 'API Error (Connection error.)' }))).toBe('transient')
  })

  it('treats auth and billing failures as fatal', () => {
    expect(classifyClaudeFailure(exitError('Invalid API key · Please run /login'))).toBe('fatal')
    expect(classifyClaudeFailure(exitError('API Error: 401 {"type":"authentication_error"}'))).toBe('fatal')
    expect(classifyClaudeFailure(exitError('Credit balance is too low'))).toBe('fatal')
  })

  it('treats unexplained non-zero exits, buffer overflow, kills and a missing binary as fatal', () => {
    expect(classifyClaudeFailure(exitError('something unexpected happened'))).toBe('fatal')
    expect(classifyClaudeFailure(spawnError('ENOBUFS', 'SIGTERM'))).toBe('fatal')
    expect(classifyClaudeFailure(spawnError('ENOENT', null))).toBe('fatal')
    expect(
      classifyClaudeFailure(Object.assign(new Error('Command failed'), { status: null, signal: 'SIGKILL', stderr: '' })),
    ).toBe('fatal')
    expect(classifyClaudeFailure('not even an error')).toBe('fatal')
  })
})

describe('runClaude', () => {
  it('runs claude once with the full budget, a raised output buffer and a secret-free env', async () => {
    const { run, calls } = harness([{ tookMs: 4 * MIN, output: 'done' }])

    await expect(run()).resolves.toBe('done')

    expect(calls).toHaveLength(1)
    expect(calls[0].cmd).toBe('claude')
    expect(calls[0].args).toEqual(buildClaudeArgs('implement', PROMPT))
    expect(calls[0].opts.cwd).toBe('/tmp/work')
    expect(calls[0].opts.timeout).toBe(CLAUDE_BUDGET_MS)
    expect(calls[0].opts.maxBuffer).toBe(CLAUDE_MAX_BUFFER_BYTES)
    expect(calls[0].opts.killSignal).toBe('SIGKILL')
    expect(calls[0].opts.env).toEqual({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-x' })
  })

  it('allows far more output than the 1 MB execFileSync default', () => {
    expect(CLAUDE_MAX_BUFFER_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024)
  })

  it('uses a 30 minute overall budget', () => {
    expect(CLAUDE_BUDGET_MS).toBe(30 * MIN)
  })

  it('never retries a timeout', async () => {
    const { run, calls } = harness([{ tookMs: CLAUDE_BUDGET_MS, error: spawnError('ETIMEDOUT') }])

    await expect(run()).rejects.toThrow(/timed out/i)
    expect(calls).toHaveLength(1)
  })

  it('does not retry auth errors or other non-transient exits', async () => {
    const auth = harness([{ tookMs: 5_000, error: exitError('Invalid API key · Please run /login') }])
    await expect(auth.run()).rejects.toThrow(/Invalid API key/)
    expect(auth.calls).toHaveLength(1)

    const unknown = harness([{ tookMs: 5_000, error: exitError('boom', { status: 2 }) }])
    await expect(unknown.run()).rejects.toThrow(/boom/)
    expect(unknown.calls).toHaveLength(1)
  })

  it('does not retry an output-buffer overflow', async () => {
    const { run, calls } = harness([{ tookMs: 10 * MIN, error: spawnError('ENOBUFS', 'SIGTERM') }])

    await expect(run()).rejects.toThrow(/output/i)
    expect(calls).toHaveLength(1)
  })

  it('retries a transient failure once with the same full prompt, inside the remaining budget', async () => {
    const { run, calls, sleeps } = harness([
      { tookMs: 6 * MIN, error: exitError('API Error: 529 {"type":"overloaded_error"}') },
      { tookMs: 3 * MIN, output: 'second attempt ok' },
    ])

    await expect(run()).resolves.toBe('second attempt ok')

    expect(calls).toHaveLength(2)
    expect(calls[1].args).toEqual(calls[0].args)
    expect(sleeps).toEqual([CLAUDE_RETRY_BACKOFF_MS])
    expect(calls[1].opts.timeout).toBe(CLAUDE_BUDGET_MS - 6 * MIN - CLAUDE_RETRY_BACKOFF_MS)
    expect(calls[1].opts.env).toEqual({ PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-x' })
  })

  it('gives up after the single retry', async () => {
    const { run, calls } = harness([
      { tookMs: 1 * MIN, error: exitError('API Error: 529 overloaded') },
      { tookMs: 1 * MIN, error: exitError('API Error: 529 overloaded') },
    ])

    await expect(run()).rejects.toThrow(/529/)
    expect(calls).toHaveLength(2)
  })

  it('skips the retry when too little of the budget remains', async () => {
    const elapsed = CLAUDE_BUDGET_MS - CLAUDE_MIN_RETRY_BUDGET_MS + 1
    const { run, calls, sleeps } = harness([{ tookMs: elapsed, error: exitError('API Error: 529 overloaded') }])

    await expect(run()).rejects.toThrow(/529/)
    expect(calls).toHaveLength(1)
    expect(sleeps).toEqual([])
  })

  it('never lets both attempts together exceed the budget', async () => {
    const { run, calls } = harness([
      { tookMs: 20 * MIN, error: exitError('read ECONNRESET') },
      { tookMs: 9 * MIN, output: 'ok' },
    ])

    await run()

    const secondTimeout = calls[1].opts.timeout as number
    expect(20 * MIN + CLAUDE_RETRY_BACKOFF_MS + secondTimeout).toBeLessThanOrEqual(CLAUDE_BUDGET_MS)
  })

  it('reports failures without echoing the prompt back into the stored error', async () => {
    const { run } = harness([{ tookMs: 5_000, error: exitError('Credit balance is too low') }])

    const err = await run().then(
      () => null,
      (e: Error) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain('Credit balance is too low')
    expect(err!.message).not.toContain('UNIQUE-PROMPT-MARKER')
  })

  it('uses the scan arguments in scan mode', async () => {
    const { run, calls } = harness([{ tookMs: 1 * MIN, output: '{"findings":[]}' }])

    await run({ mode: 'scan' })

    expect(calls[0].args).toEqual(buildClaudeArgs('scan', PROMPT))
  })
})
