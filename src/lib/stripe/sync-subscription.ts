import type { TierName } from '@/lib/constants/tiers'
import {
  isTerminalSubscriptionStatus,
  resolveSubscriptionTier,
} from '@/lib/stripe/subscription-state'

/** The parts of a live Stripe subscription that decide an org's billing state. */
export type SubscriptionSnapshot = {
  id: string
  status: string
  customerId: string | null
  priceIds: string[]
  metadata: { org_id?: string | null; tier?: string | null }
}

export type OrgBillingState = {
  id: string
  tier: TierName
  stripe_subscription_id: string | null
}

export type OrgBillingUpdate = Pick<
  OrgBillingState,
  'tier' | 'stripe_subscription_id'
>

export type SubscriptionSyncDeps = {
  /** Live subscription from Stripe, or null when Stripe no longer has it. */
  retrieveSubscription(
    subscriptionId: string,
  ): Promise<SubscriptionSnapshot | null>
  findOrgById(orgId: string): Promise<OrgBillingState | null>
  findOrgBySubscriptionId(
    subscriptionId: string,
  ): Promise<OrgBillingState | null>
  findOrgByCustomerId(customerId: string): Promise<OrgBillingState | null>
  /**
   * Write `next` only if the org row still holds `expected` (same tier and
   * same linked subscription). Resolves false when it no longer does.
   */
  compareAndSetOrgBilling(
    expected: OrgBillingState,
    next: OrgBillingUpdate,
  ): Promise<boolean>
  env?: { STRIPE_PRO_PRICE_ID?: string; STRIPE_AUTONOMOUS_PRICE_ID?: string }
  warn?: (message: string) => void
}

export type SubscriptionSyncResult =
  | {
      outcome: 'applied' | 'unchanged'
      orgId: string
      oldTier: TierName
      newTier: TierName
      /** True only for the delivery that actually changed the stored tier. */
      tierChanged: boolean
    }
  | {
      outcome: 'ignored'
      reason:
        | 'org_not_found'
        | 'not_current_subscription'
        | 'subscription_not_found'
      orgId?: string
    }

export type SubscriptionSyncOptions = {
  /**
   * Treat a subscription Stripe cannot find as canceled. Only safe when
   * something else vouches that it is really gone (a signed
   * `customer.subscription.deleted` event). A lookup miss on its own also
   * happens when the API key belongs to another account or mode, and must not
   * downgrade a paying org.
   */
  missingMeansCanceled?: boolean
}

const MAX_ATTEMPTS = 3
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findOrgForSubscription(
  subscription: SubscriptionSnapshot,
  deps: SubscriptionSyncDeps,
): Promise<OrgBillingState | null> {
  const metadataOrgId = subscription.metadata.org_id
  // orgs.id is a uuid column: a malformed value would be a query error, and a
  // query error would make Stripe retry this event for days.
  if (metadataOrgId && UUID_PATTERN.test(metadataOrgId)) {
    const org = await deps.findOrgById(metadataOrgId)
    if (org) return org
  }

  const linked = await deps.findOrgBySubscriptionId(subscription.id)
  if (linked) return linked

  return subscription.customerId
    ? deps.findOrgByCustomerId(subscription.customerId)
    : null
}

/**
 * Converge an org's billing columns to the live state of one subscription.
 *
 * Webhook events are only a hint that something changed: Stripe retries them
 * and does not guarantee ordering, so the event payload may be stale. This
 * always re-reads the subscription from Stripe and writes the result with a
 * compare-and-set, which makes it safe to call any number of times, in any
 * order, from any event type.
 */
export async function syncSubscription(
  subscriptionId: string,
  deps: SubscriptionSyncDeps,
  options: SubscriptionSyncOptions = {},
): Promise<SubscriptionSyncResult> {
  const warn = deps.warn ?? ((message: string) => console.warn(message))

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const subscription = await deps.retrieveSubscription(subscriptionId)

    if (!subscription && !options.missingMeansCanceled) {
      warn(
        `[stripe/sync] ignoring subscription ${subscriptionId}: Stripe has no such subscription for this API key`,
      )
      return { outcome: 'ignored', reason: 'subscription_not_found' }
    }

    // A deleted subscription Stripe no longer returns is as dead as a canceled
    // one, and only the org still pointing at it has anything to clean up.
    const org = subscription
      ? await findOrgForSubscription(subscription, deps)
      : await deps.findOrgBySubscriptionId(subscriptionId)

    if (!org) {
      return { outcome: 'ignored', reason: 'org_not_found' }
    }

    if (
      org.stripe_subscription_id !== null &&
      org.stripe_subscription_id !== subscriptionId
    ) {
      warn(
        `[stripe/sync] ignoring subscription ${subscriptionId}: org ${org.id} is linked to ${org.stripe_subscription_id}`,
      )
      return {
        outcome: 'ignored',
        reason: 'not_current_subscription',
        orgId: org.id,
      }
    }

    const status = subscription?.status ?? 'canceled'
    const next: OrgBillingUpdate = {
      tier: resolveSubscriptionTier(
        status,
        subscription?.metadata.tier ?? undefined,
        subscription?.priceIds ?? [],
        deps.env,
      ),
      // Stay linked through every recoverable status so checkout keeps
      // refusing to start a second subscription alongside this one.
      stripe_subscription_id: isTerminalSubscriptionStatus(status)
        ? null
        : subscriptionId,
    }

    // Captured before the write so the answer never depends on what the
    // store does with the `org` object it handed us.
    const result = {
      orgId: org.id,
      oldTier: org.tier,
      newTier: next.tier,
    }
    const tierChanged = org.tier !== next.tier

    if (
      org.tier === next.tier &&
      org.stripe_subscription_id === next.stripe_subscription_id
    ) {
      return { outcome: 'unchanged', ...result, tierChanged: false }
    }

    // A dead subscription only has something to clean up on the org that is
    // still linked to it. An unlinked org with a paid tier got it some other
    // way (a comped plan set by hand); a replayed event for an old
    // subscription must not take that away.
    if (
      isTerminalSubscriptionStatus(status) &&
      org.stripe_subscription_id === null
    ) {
      warn(
        `[stripe/sync] ignoring ended subscription ${subscriptionId}: org ${org.id} is not linked to it`,
      )
      return {
        outcome: 'ignored',
        reason: 'not_current_subscription',
        orgId: org.id,
      }
    }

    if (await deps.compareAndSetOrgBilling(org, next)) {
      return { outcome: 'applied', ...result, tierChanged }
    }
    // Another delivery changed the row between our read and our write: start
    // over from fresh Stripe and database state rather than overwrite it.
  }

  throw new Error(
    `[stripe/sync] could not converge subscription ${subscriptionId} after ${MAX_ATTEMPTS} attempts`,
  )
}
