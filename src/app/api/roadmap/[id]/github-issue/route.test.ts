import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NextRequest } from 'next/server'

const { createClient, createAdminClient, getGitHubToken } = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  getGitHubToken: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/github/get-token', () => ({ getGitHubToken }))

import { POST } from './route'

const ITEM_ID = '5b1f6f0e-6f0b-4a53-9a55-0c1f4f3a2b10'

const OTHER_TENANT_ITEM = {
  id: ITEM_ID,
  title: 'Synthetic confidential roadmap item',
  category: 'feature',
  impact: 8,
  size: 3,
  roi_score: 2.6,
  description: 'synthetic description',
  prd_content: { problem: 'synthetic confidential PRD' },
  evidence_trail: [],
  projects: { repo_url: 'https://github.com/tenant-b/app', name: 'Tenant B' },
}

/**
 * `visibleToSession` is what RLS lets the signed-in user see. The admin client
 * bypasses RLS and always finds the row.
 */
function setup({ user, visibleToSession }: { user: { id: string } | null; visibleToSession: boolean }) {
  const sessionFrom = vi.fn(() => {
    const builder = {
      select: vi.fn(() => builder),
      eq: vi.fn(() => builder),
      maybeSingle: vi.fn(async () => ({ data: visibleToSession ? { id: ITEM_ID } : null, error: null })),
      single: vi.fn(async () => ({ data: visibleToSession ? { id: ITEM_ID } : null, error: null })),
    }
    return builder
  })
  createClient.mockResolvedValue({
    auth: { getUser: vi.fn(async () => ({ data: { user } })) },
    from: sessionFrom,
  })

  const adminUpdates: unknown[] = []
  const adminFrom = vi.fn(() => {
    const builder = {
      select: vi.fn(() => builder),
      eq: vi.fn(() => builder),
      single: vi.fn(async () => ({ data: OTHER_TENANT_ITEM, error: null })),
      update: vi.fn((patch: unknown) => {
        adminUpdates.push(patch)
        return { eq: vi.fn(async () => ({ error: null })) }
      }),
    }
    return builder
  })
  createAdminClient.mockReturnValue({ from: adminFrom })
  getGitHubToken.mockResolvedValue('gho_synthetic')

  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ html_url: 'https://github.com/tenant-b/app/issues/7', number: 7 }), {
      status: 201,
    }),
  )
  vi.stubGlobal('fetch', fetchMock)

  return { sessionFrom, adminFrom, adminUpdates, fetchMock }
}

function post() {
  return POST({} as NextRequest, { params: Promise.resolve({ id: ITEM_ID }) })
}

describe('POST /api/roadmap/[id]/github-issue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('returns 401 when signed out', async () => {
    const { adminFrom, fetchMock } = setup({ user: null, visibleToSession: false })
    const res = await post()
    expect(res.status).toBe(401)
    expect(adminFrom).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("returns 404 and never reads or mutates an item outside the caller's orgs", async () => {
    const { adminFrom, adminUpdates, fetchMock } = setup({
      user: { id: 'attacker' },
      visibleToSession: false,
    })

    const res = await post()

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: 'Not found' })
    // The service-role client must not be used to load the item, no issue may
    // be created from its contents, and its evidence trail must stay untouched.
    expect(adminFrom).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(adminUpdates).toEqual([])
  })

  it('still creates the issue for an item the caller can see', async () => {
    const { sessionFrom, adminUpdates, fetchMock } = setup({
      user: { id: 'owner' },
      visibleToSession: true,
    })

    const res = await post()

    expect(res.status).toBe(200)
    expect(sessionFrom).toHaveBeenCalledWith('roadmap_items')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(adminUpdates).toHaveLength(1)
    expect(await res.json()).toEqual({
      url: 'https://github.com/tenant-b/app/issues/7',
      number: 7,
    })
  })
})
