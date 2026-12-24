import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/lib/projects/testing/fake-supabase'

const {
  createClient,
  createAdminClient,
  getGitHubToken,
  createGitHubIssue,
  runImplementationBrief,
  checkDailyCap,
} = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  getGitHubToken: vi.fn(),
  createGitHubIssue: vi.fn(),
  runImplementationBrief: vi.fn(),
  checkDailyCap: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/github/get-token', () => ({ getGitHubToken }))
vi.mock('@/lib/ai/github-issue', () => ({ createGitHubIssue }))
vi.mock('@/lib/ai/implementation-brief', () => ({ runImplementationBrief }))
vi.mock('@/lib/ai/daily-cap', () => ({ checkDailyCap }))

import { PATCH } from './route'

const ITEM = 'item-1'
const PROJECT = 'project-1'

function setup(opts: {
  tier?: string
  implementEnabled?: boolean
  jobs?: Array<Record<string, unknown>>
  used?: number
  token?: string | null
} = {}) {
  const item = { id: ITEM, project_id: PROJECT, status: 'proposed' }
  const session = createFakeSupabase({ roadmap_items: [item] })
  createClient.mockResolvedValue({
    ...session,
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } } })) },
  })

  const admin = createFakeSupabase({
    roadmap_items: [item],
    projects: [{ id: PROJECT, orgs: { tier: opts.tier ?? 'pro' } }],
    project_settings: [
      {
        project_id: PROJECT,
        safety_daily_cap: 5,
        automation_implement_enabled: opts.implementEnabled ?? true,
      },
    ],
    build_jobs: opts.jobs ?? [],
  })
  createAdminClient.mockReturnValue(admin)

  getGitHubToken.mockResolvedValue(opts.token === undefined ? 'gho_synthetic' : opts.token)
  createGitHubIssue.mockResolvedValue({ url: 'https://github.com/acme/app/issues/1', number: 1 })
  runImplementationBrief.mockResolvedValue({ buildJobId: 'job-new', runId: 'run-1', packet: {} })
  checkDailyCap.mockImplementation(async (_p: string, cap: number) => {
    const used = opts.used ?? 0
    return { allowed: used < cap, used, remaining: Math.max(0, cap - used) }
  })
  return { admin }
}

const patch = (body: unknown) =>
  PATCH(
    new Request('https://shipsitself.com/api/roadmap/item-1', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: ITEM }) },
  )

describe('PATCH /api/roadmap/[id] auto-implement on approve', () => {
  beforeEach(() => vi.clearAllMocks())

  it('approves but does not queue an implementation for a free org, even with the settings flag on', async () => {
    const { admin } = setup({ tier: 'free', implementEnabled: true })

    const res = await patch({ status: 'approved' })

    // Approving is allowed on every plan; only the paid side effect is withheld.
    expect(res.status).toBe(200)
    expect(admin.tables.roadmap_items[0].status).toBe('approved')
    expect(runImplementationBrief).not.toHaveBeenCalled()
    const body = await res.json()
    expect(body.autoImplement).toMatchObject({
      started: false,
      code: 'upgrade_required',
      upgradeRequired: 'pro',
    })
    expect(body.autoImplement.error).toMatch(/Pro plan/)
  })

  it('queues an implementation for a paid org with the flag on', async () => {
    setup({ tier: 'pro', implementEnabled: true })

    const res = await patch({ status: 'approved' })

    expect(res.status).toBe(200)
    expect(runImplementationBrief).toHaveBeenCalledWith({
      roadmapItemId: ITEM,
      approvalMode: 'auto_approved',
      githubToken: 'gho_synthetic',
    })
    expect((await res.json()).autoImplement).toEqual({ started: true })
  })

  it('does not queue a second job while one is pending or running for the item', async () => {
    setup({
      jobs: [{ id: 'job-old', roadmap_item_id: ITEM, job_type: 'implement', status: 'running' }],
    })

    const res = await patch({ status: 'approved' })

    expect(res.status).toBe(200)
    expect(runImplementationBrief).not.toHaveBeenCalled()
    expect((await res.json()).autoImplement).toMatchObject({
      started: false,
      code: 'build_in_progress',
    })
  })

  it('does not queue once the daily cap is reached', async () => {
    setup({ used: 5 })

    const res = await patch({ status: 'approved' })

    expect(res.status).toBe(200)
    expect(runImplementationBrief).not.toHaveBeenCalled()
    expect((await res.json()).autoImplement).toMatchObject({
      started: false,
      code: 'daily_cap_reached',
    })
  })

  it('leaves auto-implement alone when the project has it switched off', async () => {
    setup({ tier: 'pro', implementEnabled: false })

    const res = await patch({ status: 'approved' })

    expect(res.status).toBe(200)
    expect(runImplementationBrief).not.toHaveBeenCalled()
    expect((await res.json()).autoImplement).toBeNull()
  })

  it('does not consider auto-implement for updates that are not an approval', async () => {
    setup({ tier: 'pro', implementEnabled: true })

    const res = await patch({ rank: 3 })

    expect(res.status).toBe(200)
    expect(runImplementationBrief).not.toHaveBeenCalled()
    expect((await res.json()).autoImplement).toBeNull()
  })
})
