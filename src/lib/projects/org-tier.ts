import { TIERS, type TierName } from '@/lib/constants/tiers'

/**
 * Narrow an untrusted value to a plan tier. Anything unrecognised is treated
 * as `free`, so a missing org, a failed join or an unknown tier string can
 * never unlock a paid feature.
 */
export function resolveTier(value: unknown): TierName {
  return typeof value === 'string' && Object.hasOwn(TIERS, value)
    ? (value as TierName)
    : 'free'
}

/**
 * Read the tier out of a PostgREST `orgs(tier)` embed. The embed is an object
 * for a many-to-one join, but supabase-js types it (and some relationships
 * return it) as an array, so accept both.
 */
export function tierFromOrgEmbed(orgs: unknown): TierName {
  const org = Array.isArray(orgs) ? orgs[0] : orgs
  return resolveTier((org as { tier?: unknown } | null | undefined)?.tier)
}
