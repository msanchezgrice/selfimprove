/**
 * Decide which existing Ships Itself account a GitHub token holder may be
 * bound to (CLI init stores their GitHub token on that account and creates
 * projects in its org, so a wrong match hands one user's repo access to
 * another).
 *
 * Trust rules:
 *  - `user.identities` is written by the auth server from a completed OAuth
 *    exchange; a `github` identity carries GitHub's immutable numeric user id.
 *  - `user.user_metadata` is writable by the account owner through
 *    `auth.updateUser()`. It is NEVER evidence of who the account belongs to.
 *    It is used below only as a hint for which accounts are worth loading.
 *  - An email is evidence only if GitHub says the token holder controls it.
 */

export type AuthIdentityForMatch = {
  provider?: string | null
  id?: string | null
  identity_data?: Record<string, unknown> | null
}

export type AuthUserForMatch = {
  id: string
  email?: string | null
  identities?: AuthIdentityForMatch[] | null
  user_metadata?: Record<string, unknown> | null
}

export type GitHubAccount = {
  /** GitHub's numeric user id: stable across renames and never reassigned. */
  id: number | string
  login: string
  /** An address GitHub vouches for (see `trustedGitHubEmail`), or null. */
  email: string | null
}

/**
 * GitHub user ids this account is linked to, read from server-managed
 * identities only. Returns null when identities were not loaded, which is
 * different from "has none".
 */
function linkedGitHubIds(user: AuthUserForMatch): string[] | null {
  if (!Array.isArray(user.identities)) return null
  const ids: string[] = []
  for (const identity of user.identities) {
    if (identity?.provider !== 'github') continue
    // The auth API exposes the provider's user id as `id` and as
    // `identity_data.sub`; accept either.
    if (identity.id) ids.push(String(identity.id))
    const sub = identity.identity_data?.sub
    if (typeof sub === 'string' || typeof sub === 'number') ids.push(String(sub))
  }
  return ids
}

/**
 * - `'identity'`: the account is linked to this exact GitHub user id.
 * - `'email'`: the account has no GitHub identity and its email is one GitHub
 *   vouches for (accounts created by CLI init have no OAuth identity).
 * - `null`: not this person's account, including when the email matches but
 *   the account is linked to a different GitHub user.
 */
export function matchGitHubAccount(
  user: AuthUserForMatch,
  github: Pick<GitHubAccount, 'id' | 'email'>,
): 'identity' | 'email' | null {
  const githubId = String(github.id)
  const linked = linkedGitHubIds(user)

  if (linked?.includes(githubId)) return 'identity'
  if (linked && linked.length > 0) return null

  if (
    github.email &&
    user.email &&
    user.email.toLowerCase() === github.email.toLowerCase()
  ) {
    return 'email'
  }
  return null
}

/**
 * The email GitHub vouches for: the public profile email (GitHub only lets a
 * verified address be public), else the verified primary address from
 * `GET /user/emails`. Never an unverified or arbitrary first entry — anyone
 * can add someone else's address to their GitHub account unverified.
 */
export function trustedGitHubEmail(publicEmail: unknown, emails: unknown): string | null {
  if (typeof publicEmail === 'string' && publicEmail) return publicEmail
  if (!Array.isArray(emails)) return null

  const primary = emails.find(
    (entry: { primary?: unknown; verified?: unknown; email?: unknown } | null) =>
      entry?.primary === true && entry?.verified === true && typeof entry.email === 'string',
  ) as { email: string } | undefined
  return primary?.email || null
}

/** Untrusted: does the account's own metadata say it is this GitHub user? */
function claimsGitHubAccount(user: AuthUserForMatch, github: GitHubAccount): boolean {
  const meta = user.user_metadata
  if (!meta) return false
  const id = String(github.id)
  return (
    String(meta.provider_id) === id ||
    String(meta.sub) === id ||
    meta.user_name === github.login
  )
}

type AdminAuthApi = {
  listUsers(params: { page: number; perPage: number }): Promise<{
    data: { users: AuthUserForMatch[] }
    error: unknown
  }>
  getUserById(id: string): Promise<{
    data: { user: AuthUserForMatch | null }
    error: unknown
  }>
}

const PAGE_SIZE = 50
/** Caps per-account loads so planted look-alike accounts cannot make one request fan out. */
const MAX_IDENTITY_LOOKUPS = 10

/**
 * Find the existing account for a verified GitHub user, or null.
 *
 * Some auth server versions return `listUsers` rows without `identities`. For
 * those rows an account that could match (trusted email, or a metadata claim)
 * is loaded individually so the decision is still made on real identities.
 */
export async function findAccountForGitHubUser(
  admin: AdminAuthApi,
  github: GitHubAccount,
): Promise<AuthUserForMatch | null> {
  let lookups = 0

  for (let page = 1; ; page++) {
    const { data, error } = await admin.listUsers({ page, perPage: PAGE_SIZE })
    const users = data?.users
    if (error || !users || users.length === 0) return null

    for (const listed of users) {
      let user = listed
      if (!Array.isArray(user.identities)) {
        // Emails are unique per account, so at most one row is loaded for the
        // email; metadata claims are free to forge, so those are budgeted.
        const emailCandidate = matchGitHubAccount(user, github) === 'email'
        const claimCandidate =
          !emailCandidate &&
          claimsGitHubAccount(user, github) &&
          lookups++ < MAX_IDENTITY_LOOKUPS

        if (emailCandidate || claimCandidate) {
          const { data: loaded } = await admin.getUserById(user.id)
          if (loaded?.user) user = loaded.user
        }
      }

      if (matchGitHubAccount(user, github)) return user
    }

    if (users.length < PAGE_SIZE) return null
  }
}
