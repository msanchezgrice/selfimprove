import { createAdminClient } from '@/lib/supabase/admin'
import { canCreateProject } from '@/lib/stripe/tier-enforcement'
import { TIERS, type TierName } from '@/lib/constants/tiers'
import { resolveTier } from './org-tier'

/** `body` is the JSON a route should return as-is with `status`. */
export type ProjectLimitResult =
  | { allowed: true; tier: TierName }
  | {
      allowed: false
      status: 403
      body: {
        error: string
        code: 'project_limit_reached'
        upgradeRequired: TierName
        limit: number
        current: number
      }
    }
  | { allowed: false; status: 503; body: { error: string; code: 'limit_unavailable' } }

/**
 * Enforce the per-plan project limit for an org before a project is created
 * with the service-role client. Call it only after the caller's membership of
 * `orgId` has been established.
 *
 * Every project counts, whatever its status: `projects.status` is writable
 * from the browser, so not counting archived projects would let an org archive
 * one, create another and unarchive.
 */
export async function checkProjectLimit(orgId: string): Promise<ProjectLimitResult> {
  const admin = createAdminClient()

  const { data: org } = await admin
    .from('orgs')
    .select('tier')
    .eq('id', orgId)
    .maybeSingle()
  const tier = resolveTier(org?.tier)

  const { count, error } = await admin
    .from('projects')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', orgId)

  if (error || count === null) {
    return {
      allowed: false,
      status: 503,
      body: {
        error: 'Could not verify your plan limits. Please try again.',
        code: 'limit_unavailable',
      },
    }
  }

  const check = canCreateProject(tier, count)
  if (!check.allowed) {
    return {
      allowed: false,
      status: 403,
      body: {
        error: `${check.reason}. Upgrade to ${TIERS[check.upgradeRequired].name} to add more.`,
        code: 'project_limit_reached',
        upgradeRequired: check.upgradeRequired,
        limit: TIERS[tier].maxProjects,
        current: count,
      },
    }
  }

  return { allowed: true, tier }
}
