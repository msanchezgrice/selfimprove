import crypto from 'crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClient } = vi.hoisted(() => ({ createAdminClient: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))

import { POST } from './route'

const SECRET = 'synthetic-webhook-secret'

type ItemRow = {
  id: string
  status: string
  build_status: string | null
  pr_number: number
  project_id: string
  projects: { repo_url: string | null } | null
}

/**
 * Fake admin client: `roadmap_items` rows are filtered by whatever `.eq()`
 * filters the route applies, exactly like PostgREST would. Anything the route
 * does not filter in the query has to be filtered by the route itself.
 */
function setup(rows: ItemRow[]) {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
  const from = vi.fn((table: string) => {
    if (table !== 'roadmap_items') throw new Error(`unexpected table ${table}`)
    const filters: Array<[string, unknown]> = []
    const builder = {
      select: vi.fn(() => builder),
      eq: vi.fn((col: string, val: unknown) => {
        filters.push([col, val])
        return builder
      }),
      update: vi.fn((patch: Record<string, unknown>) => ({
        eq: vi.fn(async (_col: string, id: string) => {
          updates.push({ id, patch })
          return { error: null }
        }),
      })),
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve(
          resolve({
            data: rows.filter((row) =>
              filters.every(([col, val]) => (row as Record<string, unknown>)[col] === val),
            ),
            error: null,
          }),
        ),
    }
    return builder
  })
  createAdminClient.mockReturnValue({ from })
  return { updates }
}

function prEvent(opts: { repoUrl: string; number: number; merged: boolean; action?: string }) {
  return {
    action: opts.action ?? 'closed',
    pull_request: {
      number: opts.number,
      merged: opts.merged,
      base: { repo: { html_url: opts.repoUrl } },
    },
  }
}

async function send(payload: unknown, { event = 'pull_request', sign = true } = {}) {
  const body = JSON.stringify(payload)
  const signature =
    'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex')
  return POST(
    new Request('https://shipsitself.com/api/webhooks/github', {
      method: 'POST',
      headers: {
        'x-github-event': event,
        'x-hub-signature-256': sign ? signature : 'sha256=' + '0'.repeat(64),
      },
      body,
    }),
  )
}

const TENANT_A: ItemRow = {
  id: 'item-a',
  status: 'building',
  build_status: 'pr_created',
  pr_number: 12,
  project_id: 'project-a',
  projects: { repo_url: 'https://github.com/tenant-a/app.git' },
}
const TENANT_B: ItemRow = {
  id: 'item-b',
  status: 'building',
  build_status: 'pr_created',
  pr_number: 12,
  project_id: 'project-b',
  projects: { repo_url: 'https://github.com/tenant-b/app' },
}

describe('POST /api/webhooks/github', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.GITHUB_WEBHOOK_SECRET = SECRET
  })

  it('still rejects a bad signature', async () => {
    const { updates } = setup([TENANT_A])
    const res = await send(
      prEvent({ repoUrl: 'https://github.com/tenant-a/app', number: 12, merged: true }),
      { sign: false },
    )
    expect(res.status).toBe(401)
    expect(updates).toEqual([])
  })

  it('marks only the item in the repo that sent the merged PR as shipped', async () => {
    const { updates } = setup([TENANT_A, TENANT_B])

    const res = await send(
      prEvent({ repoUrl: 'https://github.com/Tenant-A/App', number: 12, merged: true }),
    )

    expect(res.status).toBe(200)
    expect(updates).toEqual([
      { id: 'item-a', patch: { status: 'shipped', build_status: 'merged' } },
    ])
    expect(await res.json()).toMatchObject({ matched: 1 })
  })

  it('resets only the item in the repo that closed the PR without merging', async () => {
    const { updates } = setup([TENANT_A, TENANT_B])

    const res = await send(
      prEvent({ repoUrl: 'https://github.com/tenant-b/app', number: 12, merged: false }),
    )

    expect(res.status).toBe(200)
    expect(updates).toEqual([{ id: 'item-b', patch: { build_status: 'approved' } }])
  })

  it('touches nothing when the PR number matches but no project uses that repo', async () => {
    const { updates } = setup([TENANT_A, TENANT_B])

    const res = await send(
      prEvent({ repoUrl: 'https://github.com/attacker/app', number: 12, merged: true }),
    )

    expect(res.status).toBe(200)
    expect(updates).toEqual([])
    expect(await res.json()).toEqual({ matched: false })
  })

  it('touches nothing when the item project has no repo or an unparseable one', async () => {
    const { updates } = setup([
      { ...TENANT_A, projects: { repo_url: null } },
      { ...TENANT_B, projects: null },
    ])

    const res = await send(
      prEvent({ repoUrl: 'https://github.com/tenant-a/app', number: 12, merged: true }),
    )

    expect(updates).toEqual([])
    expect(await res.json()).toEqual({ matched: false })
  })
})
