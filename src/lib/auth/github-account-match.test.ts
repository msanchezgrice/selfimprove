import { describe, expect, it, vi } from 'vitest'
import {
  findAccountForGitHubUser,
  matchGitHubAccount,
  trustedGitHubEmail,
  type AuthUserForMatch,
} from './github-account-match'

const VICTIM = { id: 4242, login: 'victim-login', email: 'victim@example.com' }

const githubIdentity = (id: string | number) => ({
  provider: 'github',
  id: String(id),
  identity_data: { sub: String(id) },
})

describe('matchGitHubAccount', () => {
  it('never matches on user-editable metadata', () => {
    // Everything in user_metadata can be set by the account owner through
    // auth.updateUser(), including the fields a GitHub sign-in would write.
    const attacker: AuthUserForMatch = {
      id: 'attacker',
      email: 'attacker@example.com',
      identities: [githubIdentity(999)],
      user_metadata: {
        user_name: VICTIM.login,
        github_login: VICTIM.login,
        preferred_username: VICTIM.login,
        provider_id: String(VICTIM.id),
        sub: String(VICTIM.id),
        email: VICTIM.email,
      },
    }
    expect(matchGitHubAccount(attacker, VICTIM)).toBeNull()

    // ...and not for an account with no linked identities at all either.
    expect(matchGitHubAccount({ ...attacker, identities: [] }, VICTIM)).toBeNull()
  })

  it('matches the account whose linked GitHub identity has the same numeric id', () => {
    const owner: AuthUserForMatch = {
      id: 'owner',
      email: 'different-primary@example.com',
      identities: [{ provider: 'email', id: 'owner' }, githubIdentity(VICTIM.id)],
    }
    expect(matchGitHubAccount(owner, VICTIM)).toBe('identity')
    // GitHub returns the id as a number, Supabase stores it as a string.
    expect(matchGitHubAccount(owner, { ...VICTIM, id: String(VICTIM.id) })).toBe('identity')
  })

  it('accepts the provider id from either identity.id or identity_data.sub', () => {
    expect(
      matchGitHubAccount(
        { id: 'u', identities: [{ provider: 'github', id: 'identity-row-uuid', identity_data: { sub: '4242' } }] },
        VICTIM,
      ),
    ).toBe('identity')
    expect(
      matchGitHubAccount({ id: 'u', identities: [{ provider: 'github', id: '4242' }] }, VICTIM),
    ).toBe('identity')
  })

  it('ignores an identity with the same id from another provider', () => {
    const other: AuthUserForMatch = {
      id: 'other',
      email: 'other@example.com',
      identities: [{ provider: 'gitlab', id: String(VICTIM.id), identity_data: { sub: String(VICTIM.id) } }],
    }
    expect(matchGitHubAccount(other, VICTIM)).toBeNull()
  })

  it('matches an account without a GitHub identity on the trusted email, case-insensitively', () => {
    const cliCreated: AuthUserForMatch = { id: 'cli', email: 'Victim@Example.com', identities: [] }
    expect(matchGitHubAccount(cliCreated, VICTIM)).toBe('email')
    expect(matchGitHubAccount({ id: 'cli', email: 'victim@example.com' }, VICTIM)).toBe('email')
  })

  it('refuses an email match when the account is linked to a different GitHub user', () => {
    const linkedElsewhere: AuthUserForMatch = {
      id: 'someone',
      email: VICTIM.email,
      identities: [githubIdentity(777)],
    }
    expect(matchGitHubAccount(linkedElsewhere, VICTIM)).toBeNull()
  })

  it('does not match when there is no trusted email and no identity', () => {
    expect(matchGitHubAccount({ id: 'u', email: 'victim@example.com' }, { ...VICTIM, email: null })).toBeNull()
    expect(matchGitHubAccount({ id: 'u', email: null }, { ...VICTIM, email: '' })).toBeNull()
    expect(matchGitHubAccount({ id: 'u' }, VICTIM)).toBeNull()
  })
})

describe('trustedGitHubEmail', () => {
  it('prefers the public profile email', () => {
    expect(trustedGitHubEmail('public@example.com', undefined)).toBe('public@example.com')
  })

  it('otherwise uses the verified primary email', () => {
    expect(
      trustedGitHubEmail(null, [
        { email: 'old@example.com', primary: false, verified: true },
        { email: 'primary@example.com', primary: true, verified: true },
      ]),
    ).toBe('primary@example.com')
  })

  it('never falls back to an unverified or non-primary address', () => {
    expect(
      trustedGitHubEmail(null, [
        { email: 'someone-elses@example.com', primary: true, verified: false },
        { email: 'secondary@example.com', primary: false, verified: true },
      ]),
    ).toBeNull()
    expect(trustedGitHubEmail(null, [])).toBeNull()
    expect(trustedGitHubEmail(null, { message: 'Not Found' })).toBeNull()
    expect(trustedGitHubEmail('', null)).toBeNull()
  })
})

describe('findAccountForGitHubUser', () => {
  function adminApi(pages: AuthUserForMatch[][], full: Record<string, AuthUserForMatch> = {}) {
    return {
      listUsers: vi.fn(async ({ page }: { page: number; perPage: number }) => ({
        data: { users: pages[page - 1] ?? [] },
        error: null,
      })),
      getUserById: vi.fn(async (id: string) => ({
        data: { user: full[id] ?? null },
        error: null,
      })),
    }
  }

  const forged = (id: string, extra: Partial<AuthUserForMatch> = {}): AuthUserForMatch => ({
    id,
    email: `${id}@example.com`,
    user_metadata: { user_name: VICTIM.login, github_login: VICTIM.login, provider_id: String(VICTIM.id) },
    ...extra,
  })

  it('returns null when the only "match" is forged metadata', async () => {
    const api = adminApi([[forged('attacker', { identities: [githubIdentity(999)] })]])
    expect(await findAccountForGitHubUser(api, VICTIM)).toBeNull()
    expect(api.getUserById).not.toHaveBeenCalled()
  })

  it('verifies a metadata claim against the real identities when the listing omits them', async () => {
    // listUsers row without `identities`: metadata is only a hint for which
    // account to load, the decision still comes from the loaded identities.
    const api = adminApi([[forged('attacker')]], {
      attacker: forged('attacker', { identities: [githubIdentity(999)] }),
    })
    expect(await findAccountForGitHubUser(api, VICTIM)).toBeNull()
    expect(api.getUserById).toHaveBeenCalledWith('attacker')
  })

  it('finds the genuine account by identity when the listing omits identities', async () => {
    const genuine: AuthUserForMatch = {
      id: 'genuine',
      email: 'private-primary@example.com',
      user_metadata: { user_name: VICTIM.login, provider_id: String(VICTIM.id) },
    }
    const api = adminApi([[forged('attacker'), genuine]], {
      attacker: forged('attacker', { identities: [] }),
      genuine: { ...genuine, identities: [githubIdentity(VICTIM.id)] },
    })
    expect((await findAccountForGitHubUser(api, VICTIM))?.id).toBe('genuine')
  })

  it('finds an email match on a later page', async () => {
    const filler = Array.from({ length: 50 }, (_, i) => ({ id: `u${i}`, email: `u${i}@example.com`, identities: [] }))
    const api = adminApi([filler, [{ id: 'cli', email: VICTIM.email, identities: [] }]])
    expect((await findAccountForGitHubUser(api, VICTIM))?.id).toBe('cli')
    expect(api.listUsers).toHaveBeenCalledTimes(2)
  })

  it('stops loading forged-claim accounts once the lookup budget is spent', async () => {
    const many = Array.from({ length: 40 }, (_, i) => forged(`fake${i}`))
    const api = adminApi([many])
    expect(await findAccountForGitHubUser(api, VICTIM)).toBeNull()
    expect(api.getUserById.mock.calls.length).toBeLessThanOrEqual(10)
  })

  it('still checks the identities of the email-matched account after the budget is spent', async () => {
    // 40 planted look-alikes ahead of the one account that has the trusted
    // email. That account is linked to a different GitHub user, so it must be
    // loaded and refused rather than matched blind.
    const many = Array.from({ length: 40 }, (_, i) => forged(`fake${i}`))
    const emailRow: AuthUserForMatch = { id: 'email-row', email: VICTIM.email }
    const api = adminApi([[...many, emailRow]], {
      'email-row': { ...emailRow, identities: [githubIdentity(777)] },
    })
    expect(await findAccountForGitHubUser(api, VICTIM)).toBeNull()
    expect(api.getUserById).toHaveBeenCalledWith('email-row')
  })

  it('returns null when the user listing fails', async () => {
    const api = adminApi([])
    api.listUsers.mockResolvedValueOnce({ data: { users: [] }, error: { message: 'synthetic' } as never })
    expect(await findAccountForGitHubUser(api, VICTIM)).toBeNull()
  })
})
