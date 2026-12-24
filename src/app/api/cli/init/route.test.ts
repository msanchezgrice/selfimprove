import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/lib/projects/testing/fake-supabase'

const mocks = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  authenticateApiKey: vi.fn(),
  getGitHubTokenFromApiKey: vi.fn(),
  queueScanJob: vi.fn(),
  seedProjectSignals: vi.fn(),
  importGitHubIssues: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: mocks.createAdminClient }))
vi.mock('@/lib/auth/api-key', () => ({
  authenticateApiKey: mocks.authenticateApiKey,
  getGitHubTokenFromApiKey: mocks.getGitHubTokenFromApiKey,
}))
vi.mock('@/lib/ai/queue-build', () => ({ queueScanJob: mocks.queueScanJob }))
vi.mock('@/lib/ai/cold-start', () => ({ seedProjectSignals: mocks.seedProjectSignals }))
vi.mock('@/lib/ai/import-github-issues', () => ({ importGitHubIssues: mocks.importGitHubIssues }))
vi.mock('@/lib/crypto', () => ({ encrypt: (value: string) => `enc(${value})` }))

import { POST } from './route'

type AuthUser = {
  id: string
  email: string
  user_metadata?: Record<string, unknown>
  identities?: Array<{ provider: string; id: string; identity_data?: Record<string, unknown> }>
}

const VICTIM_TOKEN = 'gho_victimsynthetictoken'

function setup(opts: {
  authUsers?: AuthUser[]
  tables?: Record<string, Array<Record<string, unknown>>>
  github?: { user: Record<string, unknown>; emails?: unknown; emailsStatus?: number }
}) {
  const db = createFakeSupabase({
    orgs: [],
    org_members: [],
    projects: [],
    project_settings: [],
    ...opts.tables,
  })
  const authUsers = [...(opts.authUsers ?? [])]
  const createUser = vi.fn(async (attrs: { email: string }) => {
    if (authUsers.some((u) => u.email === attrs.email)) {
      return { data: { user: null }, error: { message: 'already registered' } }
    }
    const user = { id: `new-user-${authUsers.length + 1}`, email: attrs.email, identities: [] }
    authUsers.push(user)
    return { data: { user }, error: null }
  })
  const admin = {
    listUsers: vi.fn(async ({ page }: { page: number }) => ({
      data: { users: page === 1 ? authUsers : [] },
      error: null,
    })),
    getUserById: vi.fn(async (id: string) => ({
      data: { user: authUsers.find((u) => u.id === id) ?? null },
      error: null,
    })),
    createUser,
    generateLink: vi.fn(async () => ({
      data: { properties: { action_link: 'https://shipsitself.com/auth/callback?synthetic=1' } },
    })),
  }
  mocks.createAdminClient.mockReturnValue({ ...db, auth: { admin } })
  mocks.queueScanJob.mockResolvedValue('scan-job')
  mocks.seedProjectSignals.mockResolvedValue(0)
  mocks.importGitHubIssues.mockResolvedValue(undefined)

  const fetchMock = vi.fn(async (url: string | URL) => {
    const href = String(url)
    if (href === 'https://api.github.com/user') {
      return new Response(JSON.stringify(opts.github?.user ?? {}), { status: opts.github ? 200 : 401 })
    }
    if (href === 'https://api.github.com/user/emails') {
      return new Response(JSON.stringify(opts.github?.emails ?? []), {
        status: opts.github?.emailsStatus ?? 200,
      })
    }
    throw new Error(`unexpected fetch ${href}`)
  })
  vi.stubGlobal('fetch', fetchMock)

  return { db, admin, createUser }
}

const post = (token: string, body: Record<string, unknown>) =>
  POST(
    new Request('https://shipsitself.com/api/cli/init', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  )

const tokenWrites = (db: ReturnType<typeof createFakeSupabase>) =>
  db.writes.filter((w) => w.table === 'org_members' && 'github_token' in w.values)

describe('POST /api/cli/init account matching', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it("does not bind a victim's GitHub token to an account that only claims their login in user_metadata", async () => {
    // The attacker edited their own user_metadata to name the victim's GitHub
    // login, then waits for the victim to run CLI init.
    const { db, createUser } = setup({
      authUsers: [
        {
          id: 'attacker',
          email: 'attacker@example.com',
          user_metadata: { user_name: 'victim-login', github_login: 'victim-login' },
          identities: [{ provider: 'github', id: '999', identity_data: { sub: '999' } }],
        },
      ],
      tables: {
        orgs: [{ id: 'attacker-org', tier: 'pro' }],
        org_members: [{ id: 'm-attacker', org_id: 'attacker-org', user_id: 'attacker', github_token: 'enc(old)' }],
      },
      github: {
        user: { id: 4242, login: 'victim-login', name: 'Synthetic Victim', email: null },
        emails: [{ email: 'victim@example.com', primary: true, verified: true }],
      },
    })

    const res = await post(VICTIM_TOKEN, { repo_url: 'https://github.com/victim-login/private-repo' })
    const body = await res.json()

    expect(res.status).toBe(200)
    // The victim gets their own new account...
    expect(body.is_new_user).toBe(true)
    expect(createUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'victim@example.com' }))
    // ...and nothing of theirs lands on the attacker's membership or org.
    expect(db.tables.org_members.find((m) => m.user_id === 'attacker')?.github_token).toBe('enc(old)')
    expect(tokenWrites(db).every((w) => !w.matched?.includes('m-attacker'))).toBe(true)
    expect(db.tables.projects.filter((p) => p.org_id === 'attacker-org')).toEqual([])
    expect(mocks.queueScanJob).toHaveBeenCalledTimes(1)
    expect(db.tables.projects).toHaveLength(1)
    expect(db.tables.projects[0].org_id).not.toBe('attacker-org')
  })

  it('binds to the account whose linked GitHub identity has the same numeric id, even if the email differs', async () => {
    const { db, createUser } = setup({
      authUsers: [
        {
          id: 'owner',
          email: 'private-primary@example.com',
          user_metadata: { user_name: 'renamed-since-signup' },
          identities: [{ provider: 'github', id: '4242', identity_data: { sub: '4242' } }],
        },
      ],
      tables: {
        orgs: [{ id: 'owner-org', tier: 'pro' }],
        org_members: [{ id: 'm-owner', org_id: 'owner-org', user_id: 'owner', github_token: null }],
      },
      github: {
        user: { id: 4242, login: 'victim-login', name: 'Synthetic Owner', email: null },
        emailsStatus: 404, // token without the user:email scope
        emails: { message: 'Not Found' },
      },
    })

    const res = await post(VICTIM_TOKEN, { repo_url: 'https://github.com/victim-login/app' })

    expect(res.status).toBe(200)
    expect((await res.json()).is_new_user).toBe(false)
    expect(createUser).not.toHaveBeenCalled()
    expect(db.tables.org_members[0].github_token).toBe(`enc(${VICTIM_TOKEN})`)
    expect(db.tables.projects[0].org_id).toBe('owner-org')
  })

  it('never uses an unverified GitHub email to find or create an account', async () => {
    // The token holder added someone else's address to their GitHub account
    // without verifying it. That address has a Ships Itself account.
    const { db, createUser } = setup({
      authUsers: [{ id: 'target', email: 'target@example.com', identities: [] }],
      tables: {
        orgs: [{ id: 'target-org', tier: 'pro' }],
        org_members: [{ id: 'm-target', org_id: 'target-org', user_id: 'target', github_token: 'enc(old)' }],
      },
      github: {
        user: { id: 31337, login: 'squatter', name: null, email: null },
        emails: [{ email: 'target@example.com', primary: true, verified: false }],
      },
    })

    const res = await post('gho_squattersynthetictoken', { name: 'Synthetic' })

    expect(res.status).toBe(200)
    expect(db.tables.org_members.find((m) => m.user_id === 'target')?.github_token).toBe('enc(old)')
    expect(db.tables.projects.filter((p) => p.org_id === 'target-org')).toEqual([])
    expect(createUser).toHaveBeenCalledTimes(1)
    expect(createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'squatter@users.noreply.github.com' }),
    )
  })

  it('rejects a GitHub response without a numeric user id', async () => {
    const { db, createUser } = setup({
      github: { user: { login: 'no-id', email: 'no-id@example.com' } },
    })
    const res = await post(VICTIM_TOKEN, { name: 'Synthetic' })
    expect(res.status).toBe(401)
    expect(createUser).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })
})

describe('POST /api/cli/init project limit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  function apiKeyOrg(tier: string, existing: Array<Record<string, unknown>>) {
    const ctx = setup({
      tables: {
        orgs: [{ id: 'org-1', tier }],
        projects: existing.map((p, i) => ({ id: `existing-${i}`, org_id: 'org-1', ...p })),
      },
    })
    mocks.authenticateApiKey.mockResolvedValue({ userId: 'user-1', orgId: 'org-1' })
    mocks.getGitHubTokenFromApiKey.mockResolvedValue(null)
    return ctx
  }

  it('refuses a second project on the free plan with 403 and upgrade info', async () => {
    const { db } = apiKeyOrg('free', [{ slug: 'first' }])

    const res = await post('si_synthetic', { name: 'Second' })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: 'Free plan allows 1 project. Upgrade to Pro to add more.',
      code: 'project_limit_reached',
      upgradeRequired: 'pro',
      limit: 1,
      current: 1,
      upgrade_url: 'https://shipsitself.com/pricing',
    })
    expect(db.tables.projects).toHaveLength(1)
    expect(mocks.seedProjectSignals).not.toHaveBeenCalled()
  })

  it('still answers idempotently for a project that already exists at the limit', async () => {
    apiKeyOrg('free', [{ slug: 'first' }])
    const res = await post('si_synthetic', { name: 'First' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ message: 'Project already exists', project_id: 'existing-0' })
  })

  it('creates a project while under the limit', async () => {
    const { db } = apiKeyOrg('pro', [{ slug: 'first' }, { slug: 'second' }])
    const res = await post('si_synthetic', { name: 'Third' })
    expect(res.status).toBe(200)
    expect(db.tables.projects).toHaveLength(3)
  })
})
