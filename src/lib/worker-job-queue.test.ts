import { describe, expect, it, vi } from 'vitest'

import {
  REQUEUE_MARKER,
  claimNextJob,
  completeJob,
  failJob,
  recoverStaleJobs,
  runWorkerCycle,
  type QueueDb,
} from '../../worker/job-queue'
import { CLAUDE_BUDGET_MS, MAX_JOB_DURATION_MS, STALE_JOB_THRESHOLD_MS } from '../../worker/limits'

// ---------------------------------------------------------------------------
// Hand-written in-memory stand-in for the Supabase client. It honours the
// filters at the moment a statement executes (like Postgres re-checking the
// WHERE clause under the row lock), which is what makes the claim/recovery
// race tests meaningful.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>
type Op = 'select' | 'update'
type Result = { data: Row[] | null; error: { message: string } | null }

class FakeQuery implements PromiseLike<Result> {
  private op: Op = 'select'
  private values: Row = {}
  private returning = false
  private filters: Array<(row: Row) => boolean> = []
  private orderBy: { column: string; ascending: boolean } | null = null
  private max: number | null = null

  constructor(
    private db: FakeDb,
    private table: string,
  ) {}

  select() {
    if (this.op === 'update') this.returning = true
    return this
  }
  update(values: Row) {
    this.op = 'update'
    this.values = values
    return this
  }
  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value)
    return this
  }
  lt(column: string, value: string) {
    this.filters.push((row) => typeof row[column] === 'string' && (row[column] as string) < value)
    return this
  }
  order(column: string, opts: { ascending: boolean }) {
    this.orderBy = { column, ascending: opts.ascending }
    return this
  }
  limit(count: number) {
    this.max = count
    return this
  }

  private execute(): Result {
    const hook = this.db.hooks.find((h) => h.table === this.table && h.op === this.op)
    if (hook) {
      this.db.hooks.splice(this.db.hooks.indexOf(hook), 1)
      const outcome = hook.run()
      if (outcome) return { data: null, error: outcome }
    }

    const rows = this.db.tables[this.table] ?? []
    let matched = rows.filter((row) => this.filters.every((f) => f(row)))
    this.db.statements.push({ table: this.table, op: this.op, values: this.values, matched: matched.length })

    if (this.op === 'update') {
      for (const row of matched) Object.assign(row, this.values)
      return { data: this.returning ? matched.map((r) => ({ ...r })) : null, error: null }
    }

    if (this.orderBy) {
      const { column, ascending } = this.orderBy
      matched = [...matched].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1))
    }
    if (this.max !== null) matched = matched.slice(0, this.max)
    return { data: matched.map((r) => ({ ...r })), error: null }
  }

  then<A = Result, B = never>(
    onfulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    let result: Promise<Result>
    try {
      result = Promise.resolve(this.execute())
    } catch (err) {
      result = Promise.reject(err)
    }
    return result.then(onfulfilled, onrejected)
  }
}

class FakeDb {
  tables: Record<string, Row[]>
  statements: Array<{ table: string; op: Op; values: Row; matched: number }> = []
  hooks: Array<{ table: string; op: Op; run: () => { message: string } | void }> = []

  constructor(tables: Record<string, Row[]>) {
    this.tables = tables
  }

  from(table: string) {
    return new FakeQuery(this, table)
  }

  /** Run `fn` just before the next `op` on `table` executes; return an error object to make it fail. */
  beforeNext(table: string, op: Op, run: () => { message: string } | void) {
    this.hooks.push({ table, op, run })
  }

  job(id: string): Row {
    const row = this.tables.build_jobs.find((r) => r.id === id)
    if (!row) throw new Error(`no job ${id}`)
    return row
  }

  item(id: string): Row {
    const row = this.tables.roadmap_items.find((r) => r.id === id)
    if (!row) throw new Error(`no roadmap item ${id}`)
    return row
  }

  updatesTo(table: string) {
    return this.statements.filter((s) => s.table === table && s.op === 'update')
  }

  get client(): QueueDb {
    return this as unknown as QueueDb
  }
}

const NOW = new Date('2026-06-01T12:00:00.000Z')
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString()
const STALE_MIN = STALE_JOB_THRESHOLD_MS / 60_000

function job(overrides: Row = {}): Row {
  return {
    id: 'job-1',
    created_at: minutesAgo(200),
    roadmap_item_id: null,
    project_id: 'proj-1',
    job_type: 'implement',
    status: 'pending',
    repo_url: 'https://github.com/acme/app',
    github_token: 'enc',
    prompt: 'do the thing',
    result: null,
    error: null,
    started_at: null,
    completed_at: null,
    ...overrides,
  }
}

function makeDb(jobs: Row[], items: Row[] = []) {
  return new FakeDb({ build_jobs: jobs, roadmap_items: items })
}

const quiet = { log: () => {}, warn: () => {}, error: () => {} }

// ---------------------------------------------------------------------------

describe('job timing limits', () => {
  it('keeps the stale threshold comfortably above the longest a live job can run', () => {
    expect(MAX_JOB_DURATION_MS).toBeGreaterThan(CLAUDE_BUDGET_MS)
    expect(STALE_JOB_THRESHOLD_MS).toBeGreaterThanOrEqual(MAX_JOB_DURATION_MS + 15 * 60_000)
  })
})

describe('claimNextJob', () => {
  it('returns null when nothing is pending', async () => {
    const db = makeDb([job({ status: 'completed' }), job({ id: 'job-2', status: 'running', started_at: minutesAgo(1) })])

    await expect(claimNextJob(db.client, NOW)).resolves.toBeNull()
    expect(db.updatesTo('build_jobs')).toHaveLength(0)
  })

  it('claims the oldest pending job and marks it running', async () => {
    const db = makeDb([
      job({ id: 'newer', created_at: minutesAgo(5) }),
      job({ id: 'older', created_at: minutesAgo(50) }),
    ])

    const claimed = await claimNextJob(db.client, NOW)

    expect(claimed?.id).toBe('older')
    expect(claimed?.status).toBe('running')
    expect(db.job('older')).toMatchObject({ status: 'running', started_at: NOW.toISOString() })
    expect(db.job('newer').status).toBe('pending')
  })

  it('lets only one of two concurrent workers claim the same job', async () => {
    const db = makeDb([job()])

    const [a, b] = await Promise.all([claimNextJob(db.client, NOW), claimNextJob(db.client, NOW)])

    expect([a, b].filter(Boolean)).toHaveLength(1)
    expect(db.job('job-1').status).toBe('running')
  })

  it('does not claim a job another worker took between the read and the update', async () => {
    const db = makeDb([job()])
    db.beforeNext('build_jobs', 'update', () => {
      Object.assign(db.job('job-1'), { status: 'running', started_at: minutesAgo(0.5) })
    })

    await expect(claimNextJob(db.client, NOW)).resolves.toBeNull()
    expect(db.job('job-1').started_at).toBe(minutesAgo(0.5))
  })

  it('gives two concurrent workers two different jobs when two are pending', async () => {
    const db = makeDb([job({ id: 'a', created_at: minutesAgo(20) }), job({ id: 'b', created_at: minutesAgo(10) })])

    const claimed = await Promise.all([claimNextJob(db.client, NOW), claimNextJob(db.client, NOW)])

    expect(claimed.map((j) => j?.id).sort()).toEqual(['a', 'b'])
  })

  it('keeps the requeue marker when claiming a previously requeued job', async () => {
    const db = makeDb([job({ error: `${REQUEUE_MARKER} earlier stall` })])

    await claimNextJob(db.client, NOW)

    expect(db.job('job-1').status).toBe('running')
    expect(db.job('job-1').error).toBe(`${REQUEUE_MARKER} earlier stall`)
  })

  it('surfaces database errors instead of treating them as an empty queue', async () => {
    const db = makeDb([job()])
    db.beforeNext('build_jobs', 'select', () => ({ message: 'connection refused' }))

    await expect(claimNextJob(db.client, NOW)).rejects.toThrow(/connection refused/)
  })
})

describe('completeJob', () => {
  it('records the result on a running job and clears any requeue marker', async () => {
    const db = makeDb([job({ status: 'running', started_at: minutesAgo(3), error: `${REQUEUE_MARKER} earlier stall` })])

    await expect(completeJob(db.client, 'job-1', { type: 'scan' }, NOW)).resolves.toBe(true)

    expect(db.job('job-1')).toMatchObject({
      status: 'completed',
      result: { type: 'scan' },
      error: null,
      completed_at: NOW.toISOString(),
    })
  })

  it.each(['pending', 'failed', 'completed'])('does not overwrite a job that is %s', async (status) => {
    const db = makeDb([job({ status, result: null })])

    await expect(completeJob(db.client, 'job-1', { type: 'scan' }, NOW)).resolves.toBe(false)

    expect(db.job('job-1')).toMatchObject({ status, result: null, completed_at: null })
  })
})

describe('failJob', () => {
  it('marks a running job failed and resets its roadmap item to approved', async () => {
    const db = makeDb(
      [job({ status: 'running', started_at: minutesAgo(3), roadmap_item_id: 'item-1' })],
      [{ id: 'item-1', build_status: 'building' }],
    )

    await expect(failJob(db.client, { id: 'job-1', roadmap_item_id: 'item-1' }, 'clone failed', NOW)).resolves.toBe(true)

    expect(db.job('job-1')).toMatchObject({ status: 'failed', error: 'clone failed', completed_at: NOW.toISOString() })
    expect(db.item('item-1').build_status).toBe('approved')
  })

  it('leaves the job and roadmap item alone when the job is no longer running', async () => {
    const db = makeDb(
      [job({ status: 'pending', roadmap_item_id: 'item-1', error: `${REQUEUE_MARKER} earlier stall` })],
      [{ id: 'item-1', build_status: 'building' }],
    )

    await expect(failJob(db.client, { id: 'job-1', roadmap_item_id: 'item-1' }, 'late failure', NOW)).resolves.toBe(false)

    expect(db.job('job-1')).toMatchObject({ status: 'pending', error: `${REQUEUE_MARKER} earlier stall` })
    expect(db.item('item-1').build_status).toBe('building')
  })

  it('handles jobs without a roadmap item', async () => {
    const db = makeDb([job({ status: 'running', started_at: minutesAgo(3), job_type: 'scan' })])

    await expect(failJob(db.client, { id: 'job-1', roadmap_item_id: null }, 'scan failed', NOW)).resolves.toBe(true)

    expect(db.updatesTo('roadmap_items')).toHaveLength(0)
  })
})

describe('recoverStaleJobs', () => {
  it('leaves running jobs alone until they exceed the stale threshold', async () => {
    const db = makeDb([
      // 40 min: the old 35 min reset would have re-queued this live job.
      job({ id: 'live-40', status: 'running', started_at: minutesAgo(40) }),
      job({ id: 'almost', status: 'running', started_at: minutesAgo(STALE_MIN - 1) }),
    ])

    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: [], failed: [] })

    expect(db.job('live-40').status).toBe('running')
    expect(db.job('almost').status).toBe('running')
  })

  it('re-queues a stale job once and marks it as requeued', async () => {
    const db = makeDb([job({ status: 'running', started_at: minutesAgo(STALE_MIN + 1) })])

    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: ['job-1'], failed: [] })

    expect(db.job('job-1')).toMatchObject({ status: 'pending', started_at: null })
    expect(String(db.job('job-1').error).startsWith(REQUEUE_MARKER)).toBe(true)
  })

  it('fails a stale job that was already requeued once and resets its roadmap item', async () => {
    const db = makeDb(
      [
        job({
          status: 'running',
          started_at: minutesAgo(STALE_MIN + 1),
          roadmap_item_id: 'item-1',
          error: `${REQUEUE_MARKER} earlier stall`,
        }),
      ],
      [{ id: 'item-1', build_status: 'building' }],
    )

    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: [], failed: ['job-1'] })

    const row = db.job('job-1')
    expect(row).toMatchObject({ status: 'failed', completed_at: NOW.toISOString() })
    expect(String(row.error)).toMatch(/stalled/i)
    expect(String(row.error).startsWith(REQUEUE_MARKER)).toBe(false)
    expect(db.item('item-1').build_status).toBe('approved')
  })

  it('stops a poison job after one requeue: stall, requeue, claim, stall, fail', async () => {
    const db = makeDb(
      [job({ status: 'running', started_at: minutesAgo(STALE_MIN + 1), roadmap_item_id: 'item-1' })],
      [{ id: 'item-1', build_status: 'building' }],
    )

    await recoverStaleJobs(db.client, NOW)
    const reclaimed = await claimNextJob(db.client, NOW)
    expect(reclaimed?.id).toBe('job-1')

    // The second run crashes the worker too; much later another poll notices.
    const later = new Date(NOW.getTime() + STALE_JOB_THRESHOLD_MS + 60_000)
    await expect(recoverStaleJobs(db.client, later)).resolves.toEqual({ requeued: [], failed: ['job-1'] })
    expect(db.job('job-1').status).toBe('failed')
    expect(db.item('item-1').build_status).toBe('approved')

    // And it never comes back.
    const muchLater = new Date(later.getTime() + 10 * STALE_JOB_THRESHOLD_MS)
    await expect(recoverStaleJobs(db.client, muchLater)).resolves.toEqual({ requeued: [], failed: [] })
    await expect(claimNextJob(db.client, muchLater)).resolves.toBeNull()
    expect(db.job('job-1').status).toBe('failed')
  })

  it('is idempotent when run repeatedly', async () => {
    const db = makeDb([job({ status: 'running', started_at: minutesAgo(STALE_MIN + 1) })])

    await recoverStaleJobs(db.client, NOW)
    const snapshot = { ...db.job('job-1') }
    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: [], failed: [] })

    expect(db.job('job-1')).toEqual(snapshot)
  })

  it('applies each transition once when two workers recover concurrently', async () => {
    const db = makeDb(
      [
        job({ id: 'fresh-stall', status: 'running', started_at: minutesAgo(STALE_MIN + 1) }),
        job({
          id: 'second-stall',
          status: 'running',
          started_at: minutesAgo(STALE_MIN + 1),
          roadmap_item_id: 'item-1',
          error: `${REQUEUE_MARKER} earlier stall`,
        }),
      ],
      [{ id: 'item-1', build_status: 'building' }],
    )

    const [a, b] = await Promise.all([recoverStaleJobs(db.client, NOW), recoverStaleJobs(db.client, NOW)])

    expect([...a.requeued, ...b.requeued]).toEqual(['fresh-stall'])
    expect([...a.failed, ...b.failed]).toEqual(['second-stall'])
    expect(db.job('fresh-stall').status).toBe('pending')
    expect(db.job('second-stall').status).toBe('failed')
    expect(db.updatesTo('roadmap_items')).toHaveLength(1)
  })

  it('does not requeue a job that was re-claimed after the stale read', async () => {
    const db = makeDb([job({ status: 'running', started_at: minutesAgo(STALE_MIN + 1) })])
    db.beforeNext('build_jobs', 'update', () => {
      // Another worker requeued and immediately re-claimed it.
      Object.assign(db.job('job-1'), { started_at: minutesAgo(0), error: `${REQUEUE_MARKER} earlier stall` })
    })

    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: [], failed: [] })

    expect(db.job('job-1')).toMatchObject({ status: 'running', started_at: minutesAgo(0) })
  })

  it('does not resurrect a job that finished after the stale read', async () => {
    const db = makeDb(
      [
        job({
          status: 'running',
          started_at: minutesAgo(STALE_MIN + 1),
          roadmap_item_id: 'item-1',
          error: `${REQUEUE_MARKER} earlier stall`,
        }),
      ],
      [{ id: 'item-1', build_status: 'pr_created' }],
    )
    db.beforeNext('build_jobs', 'update', () => {
      Object.assign(db.job('job-1'), { status: 'completed', error: null, completed_at: minutesAgo(0) })
    })

    await expect(recoverStaleJobs(db.client, NOW)).resolves.toEqual({ requeued: [], failed: [] })

    expect(db.job('job-1').status).toBe('completed')
    expect(db.item('item-1').build_status).toBe('pr_created')
  })
})

describe('runWorkerCycle', () => {
  const deps = (overrides: Partial<Parameters<typeof runWorkerCycle>[1]> = {}) => ({
    processJob: vi.fn(async () => ({ type: 'implement', prUrl: 'https://github.com/acme/app/pull/1' })),
    notifyJobComplete: vi.fn(async () => {}),
    now: () => NOW,
    log: quiet,
    ...overrides,
  })

  it('does nothing when the queue is empty', async () => {
    const db = makeDb([])
    const d = deps()

    await runWorkerCycle(db.client, d)

    expect(d.processJob).not.toHaveBeenCalled()
    expect(d.notifyJobComplete).not.toHaveBeenCalled()
  })

  it('claims, processes, completes and notifies', async () => {
    const db = makeDb([job()])
    const d = deps()

    await runWorkerCycle(db.client, d)

    expect(d.processJob).toHaveBeenCalledTimes(1)
    expect(d.processJob).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1', status: 'running' }))
    expect(db.job('job-1')).toMatchObject({
      status: 'completed',
      result: { type: 'implement', prUrl: 'https://github.com/acme/app/pull/1' },
      error: null,
    })
    expect(d.notifyJobComplete).toHaveBeenCalledWith('job-1')
  })

  it('records a sanitized failure, resets the roadmap item and does not notify', async () => {
    const db = makeDb([job({ roadmap_item_id: 'item-1' })], [{ id: 'item-1', build_status: 'building' }])
    const d = deps({
      processJob: vi.fn(async () => {
        throw new Error('git push https://x-access-token:gho_abcdefghijklmnopqrstuvwxyz0123@github.com/acme/app.git failed')
      }),
    })

    await runWorkerCycle(db.client, d)

    const row = db.job('job-1')
    expect(row.status).toBe('failed')
    expect(String(row.error)).toContain('x-access-token:[REDACTED]@')
    expect(String(row.error)).not.toContain('gho_abcdefghijklmnopqrstuvwxyz0123')
    expect(db.item('item-1').build_status).toBe('approved')
    expect(d.notifyJobComplete).not.toHaveBeenCalled()
  })

  it('does not notify when the job was taken away while it was being processed', async () => {
    const db = makeDb([job()])
    const d = deps({
      processJob: vi.fn(async () => {
        Object.assign(db.job('job-1'), { status: 'failed', error: 'stalled' })
        return { type: 'scan' }
      }),
    })

    await runWorkerCycle(db.client, d)

    expect(db.job('job-1')).toMatchObject({ status: 'failed', error: 'stalled', result: null })
    expect(d.notifyJobComplete).not.toHaveBeenCalled()
  })

  it('does not turn a failed completion write into a job failure', async () => {
    const db = makeDb([job({ roadmap_item_id: 'item-1' })], [{ id: 'item-1', build_status: 'pr_created' }])
    const d = deps({
      processJob: vi.fn(async () => {
        // First build_jobs update was the claim; fail the next one (the completion write).
        db.beforeNext('build_jobs', 'update', () => ({ message: 'write timeout' }))
        return { type: 'implement' }
      }),
    })

    await expect(runWorkerCycle(db.client, d)).rejects.toThrow(/write timeout/)

    expect(db.job('job-1').status).toBe('running')
    expect(db.item('item-1').build_status).toBe('pr_created')
    expect(d.notifyJobComplete).not.toHaveBeenCalled()
  })

  it('recovers stale jobs before claiming, and still claims when recovery errors', async () => {
    const db = makeDb([
      job({ id: 'stalled', status: 'running', started_at: minutesAgo(STALE_MIN + 5), created_at: minutesAgo(300) }),
    ])
    const d = deps()

    await runWorkerCycle(db.client, d)

    // Requeued by recovery, then claimed and completed in the same cycle.
    expect(d.processJob).toHaveBeenCalledTimes(1)
    expect(db.job('stalled')).toMatchObject({ status: 'completed', error: null })

    const db2 = makeDb([job({ id: 'pending-1' })])
    db2.beforeNext('build_jobs', 'select', () => ({ message: 'recovery read failed' }))
    const d2 = deps()

    await runWorkerCycle(db2.client, d2)

    expect(d2.processJob).toHaveBeenCalledTimes(1)
    expect(db2.job('pending-1').status).toBe('completed')
  })
})
