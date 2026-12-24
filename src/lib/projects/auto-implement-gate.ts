import { createAdminClient } from '@/lib/supabase/admin'
import { checkDailyCap } from '@/lib/ai/daily-cap'
import { canUseFeature } from '@/lib/stripe/tier-enforcement'
import { TIERS, type TierName } from '@/lib/constants/tiers'
import { tierFromOrgEmbed } from './org-tier'

/** Mirrors the `project_settings.safety_daily_cap` column default. */
const DEFAULT_DAILY_CAP = 5

/** `body` is the JSON a route should return as-is with `status`. */
export type AutoImplementBlock =
  | { allowed: false; status: 403; body: { error: string; code: 'upgrade_required'; upgradeRequired: TierName } }
  | { allowed: false; status: 409; body: { error: string; code: 'build_in_progress' } }
  | { allowed: false; status: 429; body: { error: string; code: 'daily_cap_reached'; used: number; remaining: number } }
  | { allowed: false; status: 503; body: { error: string; code: 'gate_unavailable' } }

export type AutoImplementGate = { allowed: true } | AutoImplementBlock

/**
 * Decide whether an AI implementation job may be queued for a roadmap item.
 *
 * Call this only after the caller has been authorised for the item. It uses
 * the service-role client on purpose: the plan boundary is the org tier, which
 * must be read from the database, not from anything the browser can write
 * (`project_settings` is writable under RLS, so the
 * `automation_implement_enabled` flag is a preference, not a permission).
 *
 * Order: plan (403) -> duplicate job (409) -> daily cap (429).
 */
export async function checkAutoImplementGate(input: {
  projectId: string
  roadmapItemId: string
}): Promise<AutoImplementGate> {
  const admin = createAdminClient()

  const { data: project } = await admin
    .from('projects')
    .select('id, orgs(tier)')
    .eq('id', input.projectId)
    .maybeSingle()

  const tierCheck = canUseFeature(tierFromOrgEmbed(project?.orgs), 'autoImplement')
  if (!tierCheck.allowed) {
    return {
      allowed: false,
      status: 403,
      body: {
        error: `Building roadmap items with AI requires the ${TIERS[tierCheck.upgradeRequired].name} plan. Upgrade to continue.`,
        code: 'upgrade_required',
        upgradeRequired: tierCheck.upgradeRequired,
      },
    }
  }

  const { count: activeJobs, error: jobsError } = await admin
    .from('build_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('roadmap_item_id', input.roadmapItemId)
    .eq('job_type', 'implement')
    .in('status', ['pending', 'running'])

  if (jobsError || activeJobs === null) {
    return {
      allowed: false,
      status: 503,
      body: {
        error: 'Could not check for an existing build. Please try again.',
        code: 'gate_unavailable',
      },
    }
  }
  if (activeJobs > 0) {
    return {
      allowed: false,
      status: 409,
      body: {
        error: 'A build is already queued or running for this item.',
        code: 'build_in_progress',
      },
    }
  }

  const { data: settings } = await admin
    .from('project_settings')
    .select('safety_daily_cap')
    .eq('project_id', input.projectId)
    .maybeSingle()

  const dailyCap =
    typeof settings?.safety_daily_cap === 'number'
      ? settings.safety_daily_cap
      : DEFAULT_DAILY_CAP
  const cap = await checkDailyCap(input.projectId, dailyCap)
  if (!cap.allowed) {
    return {
      allowed: false,
      status: 429,
      body: {
        error: `Daily improvement cap reached (${cap.used}/${dailyCap})`,
        code: 'daily_cap_reached',
        used: cap.used,
        remaining: cap.remaining,
      },
    }
  }

  return { allowed: true }
}
