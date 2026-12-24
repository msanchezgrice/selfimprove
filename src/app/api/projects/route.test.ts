import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/lib/projects/testing/fake-supabase'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  seedProjectSignals: vi.fn(),
  generateRoadmap: vi.fn(),
  importGitHubIssues: vi.fn(),
  getGitHubToken: vi.fn(),
  queueScanJob: vi.fn(),
  seedProjectBrainPages: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/ai/cold-start', () => ({ seedProjectSignals: mocks.seedProjectSignals }))
vi.mock('@/lib/ai/generate-roadmap', () => ({ generateRoadmap: mocks.generateRoadmap }))
vi.mock('@/lib/ai/import-github-issues', () => ({ importGitHubIssues: mocks.importGitHubIssues }))
vi.mock('@/lib/github/get-token', () => ({ getGitHubToken: mocks.getGitHubToken }))
vi.mock('@/lib/ai/queue-build', () => ({ queueScanJob: mocks.queueScanJob }))
vi.mock('@/lib/brain/seed-pages', () => ({ seedProjectBrainPages: mocks.seedProjectBrainPages }))

import { POST } from './route'

const ORG = 'org-1'
const USER = 'user-1'

function setup(opts: { tier?: string; existingProjects?: number; member?: boolean } = {}) {
  mocks.createClient.mockResolvedValue({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: USER } } })) },
  })
  const admin = createFakeSupabase({
    orgs: [{ id: ORG, tier: opts.tier ?? 'free' }],
    org_members: opts.member === false ? [] : [{ id: 'm1', org_id: ORG, user_id: USER }],
    projects: Array.from({ length: opts.existingProjects ?? 0 }, (_, i) => ({
      id: `existing-${i}`,
      org_id: ORG,
      status: 'active',
    })),
    project_settings: [],
  })
  mocks.createAdminClient.mockReturnValue(admin)
  mocks.seedProjectSignals.mockResolvedValue(0)
  mocks.seedProjectBrainPages.mockResolvedValue(undefined)
  mocks.getGitHubToken.mockResolvedValue(null)
  return { admin }
}

const post = (body: Record<string, unknown>) =>
  POST(
    new Request('https://shipsitself.com/api/projects', {
      method: 'POST',
      body: JSON.stringify({ org_id: ORG, name: 'Synthetic Project', ...body }),
    }),
  )

const inserts = (admin: ReturnType<typeof createFakeSupabase>, table: string) =>
  admin.writes.filter((w) => w.table === table && w.op === 'insert')
const settingsUpdates = (admin: ReturnType<typeof createFakeSupabase>) =>
  admin.writes.filter((w) => w.table === 'project_settings' && w.op === 'update')

describe('POST /api/projects', () => {
  beforeEach(() => vi.clearAllMocks())

  it('still rejects callers who are not members of the org', async () => {
    const { admin } = setup({ member: false })
    const res = await post({})
    expect(res.status).toBe(403)
    expect(inserts(admin, 'projects')).toEqual([])
  })

  it('creates the first project on the free plan', async () => {
    const { admin } = setup({ tier: 'free', existingProjects: 0 })
    const res = await post({})
    expect(res.status).toBe(200)
    expect(inserts(admin, 'projects')).toHaveLength(1)
  })

  it('refuses a second project on the free plan with 403 and upgrade info', async () => {
    const { admin } = setup({ tier: 'free', existingProjects: 1 })

    const res = await post({})

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: 'Free plan allows 1 project. Upgrade to Pro to add more.',
      code: 'project_limit_reached',
      upgradeRequired: 'pro',
      limit: 1,
      current: 1,
    })
    expect(inserts(admin, 'projects')).toEqual([])
    expect(mocks.seedProjectBrainPages).not.toHaveBeenCalled()
  })

  it('refuses a fourth project on Pro and allows a third', async () => {
    let ctx = setup({ tier: 'pro', existingProjects: 2 })
    expect((await post({})).status).toBe(200)
    expect(inserts(ctx.admin, 'projects')).toHaveLength(1)

    ctx = setup({ tier: 'pro', existingProjects: 3 })
    const res = await post({})
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ upgradeRequired: 'autonomous', limit: 3 })
    expect(inserts(ctx.admin, 'projects')).toEqual([])
  })

  it('writes only allowlisted settings, clamped to the org plan', async () => {
    const { admin } = setup({ tier: 'free' })

    const res = await post({
      settings: {
        voice_enabled: true,
        widget_color: '#000000',
        automation_implement_enabled: true,
        automation_auto_merge: true,
        // none of these may reach the service-role update
        automation_auto_approve: true,
        safety_daily_cap: 9999,
        safety_blocked_paths: [],
        ai_model_prd: 'synthetic-model',
        project_id: 'someone-elses-project',
        id: 'someone-elses-settings-row',
      },
    })

    expect(res.status).toBe(200)
    expect(settingsUpdates(admin).map((w) => w.values)).toEqual([
      {
        voice_enabled: true,
        widget_color: '#000000',
        automation_implement_enabled: false,
        automation_auto_merge: false,
      },
    ])
  })

  it('skips the settings write when nothing allowlisted was sent', async () => {
    for (const settings of [{ safety_daily_cap: 9999, project_id: 'x' }, 'automation_auto_merge', ['x']]) {
      const { admin } = setup({ tier: 'pro' })
      const res = await post({ settings })
      expect(res.status).toBe(200)
      expect(settingsUpdates(admin)).toEqual([])
    }
  })
})
