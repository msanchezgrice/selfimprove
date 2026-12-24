import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from './testing/fake-supabase'

const { createAdminClient } = vi.hoisted(() => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))

import { checkProjectLimit } from './project-limit'

const ORG = 'org-1'

function setup(tier: unknown, ownProjects: number, errors?: Record<string, string>) {
  const db = createFakeSupabase(
    {
      orgs: tier === undefined ? [] : [{ id: ORG, tier }],
      projects: [
        ...Array.from({ length: ownProjects }, (_, i) => ({
          id: `p${i}`,
          org_id: ORG,
          status: i === 0 ? 'archived' : 'active',
        })),
        // Other tenants' projects must never count against this org.
        { id: 'other-1', org_id: 'org-2', status: 'active' },
        { id: 'other-2', org_id: 'org-2', status: 'active' },
      ],
    },
    { errors },
  )
  createAdminClient.mockReturnValue(db)
}

describe('checkProjectLimit', () => {
  beforeEach(() => vi.clearAllMocks())

  it('lets a free org create its first project', async () => {
    setup('free', 0)
    expect(await checkProjectLimit(ORG)).toEqual({ allowed: true, tier: 'free' })
  })

  it('blocks a free org at one project (any status) with upgrade info', async () => {
    setup('free', 1)
    expect(await checkProjectLimit(ORG)).toEqual({
      allowed: false,
      status: 403,
      body: {
        error: 'Free plan allows 1 project. Upgrade to Pro to add more.',
        code: 'project_limit_reached',
        upgradeRequired: 'pro',
        limit: 1,
        current: 1,
      },
    })
  })

  it('applies the Pro limit of three', async () => {
    setup('pro', 2)
    expect(await checkProjectLimit(ORG)).toEqual({ allowed: true, tier: 'pro' })

    setup('pro', 3)
    expect(await checkProjectLimit(ORG)).toMatchObject({
      allowed: false,
      status: 403,
      body: {
        error: 'Pro plan allows 3 projects. Upgrade to Autonomous to add more.',
        upgradeRequired: 'autonomous',
        limit: 3,
        current: 3,
      },
    })
  })

  it('never blocks the Autonomous plan', async () => {
    setup('autonomous', 40)
    expect(await checkProjectLimit(ORG)).toEqual({ allowed: true, tier: 'autonomous' })
  })

  it('treats an unknown or missing tier as free', async () => {
    setup('enterprise', 1)
    expect(await checkProjectLimit(ORG)).toMatchObject({ allowed: false, status: 403 })
    setup(undefined, 1)
    expect(await checkProjectLimit(ORG)).toMatchObject({ allowed: false, status: 403 })
  })

  it('fails closed with 503 when the project count cannot be read', async () => {
    setup('pro', 0, { projects: 'synthetic outage' })
    expect(await checkProjectLimit(ORG)).toMatchObject({
      allowed: false,
      status: 503,
      body: { code: 'limit_unavailable' },
    })
  })
})
