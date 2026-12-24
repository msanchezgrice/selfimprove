import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createAdminClient, verifySecret } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  verifySecret: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/auth/verify-secret', () => ({ verifySecret }))
vi.mock('@/lib/crypto', () => ({ decryptIfNeeded: (v: string) => v }))

import { GET } from './route'

type Row = Record<string, unknown>

/**
 * Minimal in-memory PostgREST stand-in: honours eq / in (including
 * `metadata->>key` paths) so the route's dedupe query is exercised for real
 * rather than being hard-coded to return what the test wants.
 */
function fakeSupabase(options: { insertError?: { message: string }; selectSignalsError?: { message: string } } = {}) {
  const tables: Record<string, Row[]> = {
    projects: [{ id: 'proj_1', repo_url: 'https://github.com/acme/app', org_id: 'org_1', status: 'active' }],
    org_members: [{ org_id: 'org_1', role: 'owner', github_token: 'ghs_token' }],
    signals: [],
  }
  const insertCalls: Row[][] = []

  const read = (row: Row, column: string): unknown => {
    const path = column.match(/^(\w+)->>(\w+)$/)
    if (!path) return row[column]
    const value = (row[path[1]] as Row | undefined)?.[path[2]]
    return value === undefined || value === null ? null : String(value)
  }

  const from = (table: string) => {
    const filters: Array<(row: Row) => boolean> = []
    const builder: Record<string, unknown> = {}
    const result = () => {
      if (table === 'signals' && options.selectSignalsError) {
        return { data: null, error: options.selectSignalsError }
      }
      return { data: tables[table].filter((row) => filters.every((f) => f(row))), error: null }
    }
    builder.select = () => builder
    builder.eq = (column: string, value: unknown) => {
      filters.push((row) => read(row, column) === value)
      return builder
    }
    builder.in = (column: string, values: unknown[]) => {
      const wanted = new Set(values.map(String))
      filters.push((row) => {
        const actual = read(row, column)
        return actual !== null && actual !== undefined && wanted.has(String(actual))
      })
      return builder
    }
    builder.not = () => builder
    builder.limit = () => builder
    builder.single = async () => {
      const { data } = result()
      return { data: data?.[0] ?? null, error: null }
    }
    builder.insert = async (rows: Row[]) => {
      insertCalls.push(rows)
      if (options.insertError) return { data: null, error: options.insertError }
      tables.signals.push(...rows)
      return { data: null, error: null }
    }
    builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(result()).then(resolve, reject)
    return builder
  }

  createAdminClient.mockReturnValue({ from })
  return { tables, insertCalls }
}

function issue(number: number, labels: string[], extra: Row = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    html_url: `https://github.com/acme/app/issues/${number}`,
    created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    labels: labels.map((name) => ({ name })),
    user: { login: 'octocat' },
    ...extra,
  }
}

const request = () =>
  new Request('https://shipsitself.com/api/cron/github-activity', {
    headers: { authorization: 'Bearer test-cron-secret' },
  })

describe('GET /api/cron/github-activity', () => {
  const origCron = process.env.CRON_SECRET
  const fetchMock = vi.fn()
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = 'test-cron-secret'
    verifySecret.mockImplementation((a: string, b: string) => a === b)
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    consoleError.mockRestore()
    if (origCron === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = origCron
  })

  const issues = () => [
    issue(1, []),
    issue(2, ['bug']),
    issue(3, ['chore']),
    issue(4, ['infra', 'help wanted']),
    issue(5, [], { pull_request: { url: 'x' } }),
  ]

  it('imports each issue once with a type derived from its labels', async () => {
    const { tables } = fakeSupabase()
    fetchMock.mockImplementation(async () => Response.json(issues()))

    const res = await GET(request())

    expect(await res.json()).toMatchObject({ imported: 4 })
    expect(tables.signals.map((s) => [(s.metadata as Row).issue_number, s.type])).toEqual([
      [1, 'feedback'],
      [2, 'error'],
      [3, 'builder'],
      [4, 'builder'],
    ])
    expect(tables.signals[1]).toMatchObject({
      project_id: 'proj_1',
      title: 'GitHub #2: Issue 2',
      metadata: {
        source: 'github_activity',
        issue_number: 2,
        issue_url: 'https://github.com/acme/app/issues/2',
        labels: ['bug'],
        author: 'octocat',
      },
    })
  })

  it('does not re-import bug/chore/infra issues on later runs inside the 24h window', async () => {
    const { tables } = fakeSupabase()
    fetchMock.mockImplementation(async () => Response.json(issues()))

    // The cron runs every 6h over a 24h lookback: the same issues are seen 4 times.
    const imported: number[] = []
    for (let run = 0; run < 4; run++) {
      const res = await GET(request())
      imported.push((await res.json()).imported)
    }

    expect(imported).toEqual([4, 0, 0, 0])
    expect(tables.signals).toHaveLength(4)
  })

  it('dedupes against an issue already imported by another importer under any type', async () => {
    const { tables } = fakeSupabase()
    tables.signals.push({
      project_id: 'proj_1',
      type: 'error',
      metadata: { source: 'github_issues', issue_number: 2, issue_url: 'https://github.com/acme/app/issues/2' },
    })
    fetchMock.mockImplementation(async () => Response.json([issue(2, ['bug']), issue(3, ['chore'])]))

    const res = await GET(request())

    expect(await res.json()).toMatchObject({ imported: 1 })
    expect(tables.signals.map((s) => (s.metadata as Row).issue_number)).toEqual([2, 3])
  })

  it('does not treat another project\'s signal for the same issue number as a duplicate', async () => {
    const { tables } = fakeSupabase()
    tables.signals.push({
      project_id: 'proj_other',
      type: 'error',
      metadata: { source: 'github_activity', issue_number: 2, issue_url: 'https://github.com/other/repo/issues/2' },
    })
    fetchMock.mockImplementation(async () => Response.json([issue(2, ['bug'])]))

    const res = await GET(request())

    expect(await res.json()).toMatchObject({ imported: 1 })
  })

  it('does not confuse issue #N of a previously connected repo with #N of the current one', async () => {
    const { tables } = fakeSupabase()
    tables.signals.push({
      project_id: 'proj_1',
      type: 'error',
      metadata: { source: 'github_activity', issue_number: 2, issue_url: 'https://github.com/acme/old-app/issues/2' },
    })
    fetchMock.mockImplementation(async () => Response.json([issue(2, ['bug'])]))

    const res = await GET(request())

    expect(await res.json()).toMatchObject({ imported: 1 })
    expect(tables.signals).toHaveLength(2)
  })

  it('logs a failed insert and does not count it as imported', async () => {
    const { insertCalls } = fakeSupabase({ insertError: { message: 'violates check constraint' } })
    fetchMock.mockImplementation(async () => Response.json([issue(2, ['bug'])]))

    const res = await GET(request())

    expect(insertCalls).toHaveLength(1)
    expect(await res.json()).toMatchObject({ imported: 0 })
    expect(consoleError).toHaveBeenCalled()
    expect(JSON.stringify(consoleError.mock.calls)).toContain('violates check constraint')
  })

  it('skips the project instead of inserting blind when the dedupe lookup fails', async () => {
    const { insertCalls } = fakeSupabase({ selectSignalsError: { message: 'statement timeout' } })
    fetchMock.mockImplementation(async () => Response.json([issue(2, ['bug'])]))

    const res = await GET(request())

    expect(insertCalls).toHaveLength(0)
    expect(await res.json()).toMatchObject({ imported: 0 })
    expect(consoleError).toHaveBeenCalled()
  })

  it('rejects requests without the cron secret', async () => {
    fakeSupabase()
    const res = await GET(new Request('https://shipsitself.com/api/cron/github-activity'))
    expect(res.status).toBe(401)
  })
})
