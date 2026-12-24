import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/lib/projects/testing/fake-supabase'

const { createClient, createAdminClient, getGitHubToken, runImplementationBrief, checkDailyCap } =
  vi.hoisted(() => ({
    createClient: vi.fn(),
    createAdminClient: vi.fn(),
    getGitHubToken: vi.fn(),
    runImplementationBrief: vi.fn(),
    checkDailyCap: vi.fn(),
  }))

vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/github/get-token', () => ({ getGitHubToken }))
vi.mock('@/lib/ai/implementation-brief', () => ({ runImplementationBrief }))
vi.mock('@/lib/ai/daily-cap', () => ({ checkDailyCap }))

import { POST } from './route'

const ITEM = 'item-1'
const PROJECT = 'project-1'

function setup(opts: {
  tier?: string
  signedIn?: boolean
  visible?: boolean
  prd?: unknown
  jobs?: Array<Record<string, unknown>>
  used?: number
  dailyCap?: number
  implementEnabled?: boolean
} = {}) {
  const item = {
    id: ITEM,
    project_id: PROJECT,
    prd_content: opts.prd === undefined ? { problem: 'synthetic' } : opts.prd,
    build_status: 'approved',
  }
  // What RLS lets the signed-in user see.
  const session = createFakeSupabase({ roadmap_items: opts.visible === false ? [] : [item] })
  createClient.mockResolvedValue({
    ...session,
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: opts.signedIn === false ? null : { id: 'user-1' } },
      })),
    },
  })

  const admin = createFakeSupabase({
    roadmap_items: [item],
    projects: [{ id: PROJECT, orgs: { tier: opts.tier ?? 'pro' } }],
    project_settings: [
      {
        project_id: PROJECT,
        safety_daily_cap: opts.dailyCap ?? 5,
        automation_implement_enabled: opts.implementEnabled ?? false,
      },
    ],
    build_jobs: opts.jobs ?? [],
  })
  createAdminClient.mockReturnValue(admin)

  getGitHubToken.mockResolvedValue('gho_synthetic')
  runImplementationBrief.mockResolvedValue({ buildJobId: 'job-new', runId: 'run-1', packet: {} })
  checkDailyCap.mockImplementation(async (_p: string, cap: number) => {
    const used = opts.used ?? 0
    return { allowed: used < cap, used, remaining: Math.max(0, cap - used) }
  })
  return { admin }
}

const post = () =>
  POST(new Request('https://shipsitself.com/api/roadmap/item-1/build', { method: 'POST' }), {
    params: Promise.resolve({ id: ITEM }),
  })

describe('POST /api/roadmap/[id]/build', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns 401 when signed out and 404 for an item outside the caller orgs', async () => {
    setup({ signedIn: false })
    expect((await post()).status).toBe(401)

    setup({ visible: false })
    expect((await post()).status).toBe(404)
    expect(runImplementationBrief).not.toHaveBeenCalled()
  })

  it('refuses the free tier with 403 + upgradeRequired and queues nothing', async () => {
    const { admin } = setup({ tier: 'free' })

    const res = await post()

    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toMatchObject({ code: 'upgrade_required', upgradeRequired: 'pro' })
    expect(body.error).toMatch(/Pro plan/)
    expect(runImplementationBrief).not.toHaveBeenCalled()
    expect(admin.writes).toEqual([])
  })

  it('refuses the free tier even when the browser-writable settings flag is on', async () => {
    setup({ tier: 'free', implementEnabled: true })
    expect((await post()).status).toBe(403)
    expect(runImplementationBrief).not.toHaveBeenCalled()
  })

  it('refuses with 409 while a job for this item is already pending or running', async () => {
    for (const status of ['pending', 'running']) {
      const { admin } = setup({
        jobs: [{ id: 'job-old', roadmap_item_id: ITEM, job_type: 'implement', status }],
      })

      const res = await post()

      expect(res.status, status).toBe(409)
      expect(await res.json()).toMatchObject({ code: 'build_in_progress' })
      expect(runImplementationBrief).not.toHaveBeenCalled()
      expect(admin.writes).toEqual([])
    }
  })

  it('refuses with 429 once the project daily cap is reached', async () => {
    setup({ dailyCap: 3, used: 3 })

    const res = await post()

    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({
      error: 'Daily improvement cap reached (3/3)',
      code: 'daily_cap_reached',
      used: 3,
      remaining: 0,
    })
    expect(checkDailyCap).toHaveBeenCalledWith(PROJECT, 3)
    expect(runImplementationBrief).not.toHaveBeenCalled()
  })

  it('still requires a PRD on a paid plan', async () => {
    setup({ prd: null })
    const res = await post()
    expect(res.status).toBe(400)
    expect(runImplementationBrief).not.toHaveBeenCalled()
  })

  it('queues the build for a paid org with no active job', async () => {
    const { admin } = setup({
      tier: 'pro',
      jobs: [{ id: 'job-done', roadmap_item_id: ITEM, job_type: 'implement', status: 'completed' }],
    })

    const res = await post()

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ status: 'queued', buildJobId: 'job-new' })
    expect(runImplementationBrief).toHaveBeenCalledWith({
      roadmapItemId: ITEM,
      approvalMode: 'manual',
      githubToken: 'gho_synthetic',
    })
    expect(admin.writes).toEqual([
      { table: 'roadmap_items', op: 'update', values: { build_status: 'queued' }, matched: [ITEM] },
    ])
  })
})
