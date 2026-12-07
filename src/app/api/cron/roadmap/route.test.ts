import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClient, runDailyPipeline, verifySecret } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  runDailyPipeline: vi.fn(),
  verifySecret: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/brain/daily-pipeline', () => ({ runDailyPipeline }))
vi.mock('@/lib/auth/verify-secret', () => ({ verifySecret }))

import { GET } from './route'

function setupProjects(ids: string[]) {
  const updatedIds: string[] = []
  let eqFilterId: string | null = null

  const from = vi.fn(() => {
    const builder: Record<string, unknown> = {}
    builder.select = vi.fn(() => builder)
    builder.eq = vi.fn((col: string, val: string) => {
      if (col === 'id') eqFilterId = val
      return builder
    })
    builder.order = vi.fn(() => builder)
    builder.limit = vi.fn(() => builder)
    builder.update = vi.fn(() => ({
      eq: vi.fn(async (_c: string, id: string) => {
        updatedIds.push(id)
        return { error: null }
      }),
    }))
    builder.then = (resolve: (val: unknown) => void) => {
      const rows = (eqFilterId ? ids.filter((id) => id === eqFilterId) : ids).map((id) => ({ id }))
      return Promise.resolve(resolve({ data: rows }))
    }
    return builder
  })

  createAdminClient.mockReturnValue({ from })
  return { updatedIds }
}

describe('GET /api/cron/roadmap', () => {
  const origCron = process.env.CRON_SECRET

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = 'test-cron-secret'
    verifySecret.mockImplementation((a: string, b: string) => a === b)
    runDailyPipeline.mockImplementation(async (_sb: unknown, projectId: string) => ({
      projectId,
      durationMs: 12,
    }))
  })

  it('rejects missing or invalid authorization', async () => {
    const res = await GET(new Request('https://shipsitself.com/api/cron/roadmap'))
    expect(res.status).toBe(401)
    process.env.CRON_SECRET = origCron
  })

  it('processes all 5 projects with prdLimit=1 and bounded deadlineMs', async () => {
    const { updatedIds } = setupProjects(['p1', 'p2', 'p3', 'p4', 'p5'])

    const res = await GET(
      new Request('https://shipsitself.com/api/cron/roadmap', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.processed).toBe(5)
    expect(body.total).toBe(5)
    expect(body.timedOut).toBe(false)
    expect(body.errors).toEqual([])
    expect(runDailyPipeline).toHaveBeenCalledTimes(5)
    for (const call of runDailyPipeline.mock.calls) {
      expect(call[2]).toMatchObject({
        source: 'cron',
        prdLimit: 1,
      })
      expect(typeof call[2].deadlineMs).toBe('number')
    }
    expect(updatedIds).toHaveLength(5)
    process.env.CRON_SECRET = origCron
  })

  it('filters to a single project when ?projectId= is provided', async () => {
    setupProjects(['p1', 'p2'])
    const res = await GET(
      new Request('https://shipsitself.com/api/cron/roadmap?projectId=p2', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.processed).toBe(1)
    expect(runDailyPipeline).toHaveBeenCalledWith(expect.anything(), 'p2', expect.any(Object))
    process.env.CRON_SECRET = origCron
  })
})
