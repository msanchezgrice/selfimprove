import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from './testing/fake-supabase'

const { createAdminClient, checkDailyCap } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  checkDailyCap: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/ai/daily-cap', () => ({ checkDailyCap }))

import { checkAutoImplementGate } from './auto-implement-gate'

const PROJECT = 'project-1'
const ITEM = 'item-1'

function setup(opts: {
  tier?: unknown
  jobs?: Array<Record<string, unknown>>
  dailyCap?: number | null
  used?: number
  errors?: Record<string, string>
}) {
  const cap = opts.dailyCap === undefined ? 5 : opts.dailyCap
  const db = createFakeSupabase(
    {
      projects: [{ id: PROJECT, orgs: opts.tier === undefined ? { tier: 'pro' } : opts.tier }],
      project_settings: cap === null ? [] : [{ project_id: PROJECT, safety_daily_cap: cap }],
      build_jobs: opts.jobs ?? [],
    },
    { errors: opts.errors },
  )
  createAdminClient.mockReturnValue(db)
  checkDailyCap.mockImplementation(async (_projectId: string, dailyCap: number) => {
    const used = opts.used ?? 0
    return { allowed: used < dailyCap, used, remaining: Math.max(0, dailyCap - used) }
  })
  return db
}

const gate = () => checkAutoImplementGate({ projectId: PROJECT, roadmapItemId: ITEM })

describe('checkAutoImplementGate', () => {
  beforeEach(() => vi.clearAllMocks())

  it('allows a paid org with no active job and cap headroom', async () => {
    setup({ tier: { tier: 'pro' } })
    expect(await gate()).toEqual({ allowed: true })
    expect(checkDailyCap).toHaveBeenCalledWith(PROJECT, 5)
  })

  it('blocks the free tier with 403 and an upgrade hint, before anything else is checked', async () => {
    setup({ tier: { tier: 'free' } })
    const result = await gate()
    expect(result).toMatchObject({
      allowed: false,
      status: 403,
      body: { code: 'upgrade_required', upgradeRequired: 'pro' },
    })
    expect(result.allowed === false && result.body.error).toMatch(/Pro plan/)
    expect(checkDailyCap).not.toHaveBeenCalled()
  })

  it('fails closed when the org tier cannot be resolved', async () => {
    for (const tier of [null, {}, { tier: 'enterprise' }]) {
      setup({ tier })
      expect(await gate()).toMatchObject({
        allowed: false,
        status: 403,
        body: { upgradeRequired: 'pro' },
      })
    }
  })

  it('fails closed when the project does not exist', async () => {
    const db = setup({})
    db.tables.projects.length = 0
    expect(await gate()).toMatchObject({ allowed: false, status: 403 })
  })

  it('blocks with 409 while an implement job for this item is pending or running', async () => {
    for (const status of ['pending', 'running']) {
      setup({ jobs: [{ id: 'j1', roadmap_item_id: ITEM, job_type: 'implement', status }] })
      expect(await gate(), status).toMatchObject({
        allowed: false,
        status: 409,
        body: { code: 'build_in_progress' },
      })
    }
  })

  it('ignores finished jobs, scan jobs and jobs for other items', async () => {
    setup({
      jobs: [
        { id: 'j1', roadmap_item_id: ITEM, job_type: 'implement', status: 'completed' },
        { id: 'j2', roadmap_item_id: ITEM, job_type: 'implement', status: 'failed' },
        { id: 'j3', roadmap_item_id: null, job_type: 'scan', status: 'running' },
        { id: 'j4', roadmap_item_id: 'other-item', job_type: 'implement', status: 'pending' },
      ],
    })
    expect(await gate()).toEqual({ allowed: true })
  })

  it('blocks with 429 once the project daily cap is used up', async () => {
    setup({ dailyCap: 2, used: 2 })
    expect(await gate()).toEqual({
      allowed: false,
      status: 429,
      body: {
        error: 'Daily improvement cap reached (2/2)',
        code: 'daily_cap_reached',
        used: 2,
        remaining: 0,
      },
    })
  })

  it('falls back to the schema default cap when the settings row is missing', async () => {
    setup({ dailyCap: null })
    expect(await gate()).toEqual({ allowed: true })
    expect(checkDailyCap).toHaveBeenCalledWith(PROJECT, 5)
  })

  it('fails closed with 503 when the active-job lookup errors', async () => {
    setup({ errors: { build_jobs: 'synthetic outage' } })
    expect(await gate()).toMatchObject({
      allowed: false,
      status: 503,
      body: { code: 'gate_unavailable' },
    })
  })
})
