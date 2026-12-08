import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClient, queueScanJob, verifySecret, decryptIfNeeded } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  queueScanJob: vi.fn(),
  verifySecret: vi.fn(),
  decryptIfNeeded: vi.fn((v: string) => `decrypted:${v}`),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/ai/queue-build', () => ({ queueScanJob }))
vi.mock('@/lib/auth/verify-secret', () => ({ verifySecret }))
vi.mock('@/lib/crypto', () => ({ decryptIfNeeded }))

import { GET } from './route'

interface ProjectSpec {
  id: string
  repo_url: string
  org_id: string
  token: string | null
  nonFailedRecentScans: number
}

function setupSupabase(projects: ProjectSpec[]) {
  const statusFilters: unknown[] = []

  const from = vi.fn((table: string) => {
    if (table === 'projects') {
      const builder: Record<string, unknown> = {}
      builder.select = vi.fn(() => builder)
      builder.eq = vi.fn(() => builder)
      builder.not = vi.fn(() => builder)
      builder.then = (resolve: (val: unknown) => void) =>
        Promise.resolve(
          resolve({
            data: projects.map((p) => ({ id: p.id, repo_url: p.repo_url, org_id: p.org_id })),
          }),
        )
      return builder
    }

    if (table === 'org_members') {
      let currentOrgId = ''
      const builder: Record<string, unknown> = {}
      builder.select = vi.fn(() => builder)
      builder.eq = vi.fn((col: string, val: string) => {
        if (col === 'org_id') currentOrgId = val
        return builder
      })
      builder.not = vi.fn(() => builder)
      builder.limit = vi.fn(() => builder)
      builder.single = vi.fn(async () => {
        const match = projects.find((p) => p.org_id === currentOrgId)
        return { data: match?.token ? { github_token: match.token } : null }
      })
      return builder
    }

    if (table === 'build_jobs') {
      let currentProjectId = ''
      let filteredStatuses: unknown = null
      const builder: Record<string, unknown> = {}
      builder.select = vi.fn(() => builder)
      builder.eq = vi.fn((col: string, val: string) => {
        if (col === 'project_id') currentProjectId = val
        return builder
      })
      builder.in = vi.fn((col: string, vals: unknown[]) => {
        if (col === 'status') {
          filteredStatuses = vals
          statusFilters.push(vals)
        }
        return builder
      })
      builder.gte = vi.fn(() => builder)
      builder.then = (resolve: (val: unknown) => void) => {
        const match = projects.find((p) => p.id === currentProjectId)
        const count = filteredStatuses ? (match?.nonFailedRecentScans ?? 0) : 1
        return Promise.resolve(resolve({ count }))
      }
      return builder
    }

    throw new Error(`Unexpected table: ${table}`)
  })

  createAdminClient.mockReturnValue({ from })
  return { statusFilters }
}

describe('GET /api/cron/codebase-scan', () => {
  const origCron = process.env.CRON_SECRET

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = 'test-cron-secret'
    verifySecret.mockImplementation((a: string, b: string) => a === b)
    queueScanJob.mockResolvedValue('job-1')
  })

  it('rejects missing or invalid authorization', async () => {
    const res = await GET(new Request('https://shipsitself.com/api/cron/codebase-scan'))
    expect(res.status).toBe(401)
    process.env.CRON_SECRET = origCron
  })

  it('excludes failed scans from 6-day dedup and decrypts org github_token', async () => {
    const { statusFilters } = setupSupabase([
      {
        id: 'p-failed-only',
        repo_url: 'https://github.com/org/repo-a',
        org_id: 'org-a',
        token: 'enc-a',
        nonFailedRecentScans: 0,
      },
      {
        id: 'p-already-completed',
        repo_url: 'https://github.com/org/repo-b',
        org_id: 'org-b',
        token: 'enc-b',
        nonFailedRecentScans: 1,
      },
    ])

    const res = await GET(
      new Request('https://shipsitself.com/api/cron/codebase-scan', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    )
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ queued: 1, checked: 2 })
    expect(statusFilters).toEqual([
      ['pending', 'running', 'completed'],
      ['pending', 'running', 'completed'],
    ])
    expect(decryptIfNeeded).toHaveBeenCalledWith('enc-a')
    expect(queueScanJob).toHaveBeenCalledTimes(1)
    expect(queueScanJob).toHaveBeenCalledWith(
      'p-failed-only',
      'https://github.com/org/repo-a',
      'decrypted:enc-a',
    )
    process.env.CRON_SECRET = origCron
  })
})
