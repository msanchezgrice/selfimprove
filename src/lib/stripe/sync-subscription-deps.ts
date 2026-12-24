import type { SupabaseClient } from '@supabase/supabase-js'

import type {
  OrgBillingState,
  SubscriptionSnapshot,
  SubscriptionSyncDeps,
} from '@/lib/stripe/sync-subscription'

/** Structural subset of `Stripe.Subscription` that billing state depends on. */
type StripeSubscriptionLike = {
  id: string
  status: string
  customer: string | { id: string } | null
  metadata: Record<string, string> | null
  items: { data: Array<{ price: { id: string } | null }> }
}

type StripeSubscriptionsClient = {
  subscriptions: {
    retrieve(subscriptionId: string): Promise<StripeSubscriptionLike>
  }
}

const ORG_BILLING_COLUMNS = 'id, tier, stripe_subscription_id'

export function toSubscriptionSnapshot(
  subscription: StripeSubscriptionLike,
): SubscriptionSnapshot {
  const customer = subscription.customer
  return {
    id: subscription.id,
    status: subscription.status,
    customerId: typeof customer === 'string' ? customer : (customer?.id ?? null),
    priceIds: subscription.items.data.flatMap((item) =>
      item.price ? [item.price.id] : [],
    ),
    metadata: {
      org_id: subscription.metadata?.org_id,
      tier: subscription.metadata?.tier,
    },
  }
}

/** Stripe's "No such <object>" error, as opposed to an outage or rate limit. */
export function isMissingStripeResource(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'resource_missing'
  )
}

/**
 * Production wiring for `syncSubscription`. `supabase` must be the
 * service-role client: `tier` and the Stripe id columns are not writable by
 * signed-in users (see migration 00016).
 */
export function createSubscriptionSyncDeps(
  stripe: StripeSubscriptionsClient,
  supabase: SupabaseClient,
): SubscriptionSyncDeps {
  // Lookup errors must throw: reporting "no org" on a database outage would
  // acknowledge the event to Stripe and silently lose the change.
  async function findOrgBy(
    column: 'id' | 'stripe_subscription_id' | 'stripe_customer_id',
    value: string,
  ): Promise<OrgBillingState | null> {
    const { data, error } = await supabase
      .from('orgs')
      .select(ORG_BILLING_COLUMNS)
      .eq(column, value)
      .maybeSingle()
    if (error) {
      throw new Error(`[stripe/sync] org lookup by ${column} failed: ${error.message}`)
    }
    return (data as OrgBillingState | null) ?? null
  }

  return {
    async retrieveSubscription(subscriptionId) {
      try {
        return toSubscriptionSnapshot(
          await stripe.subscriptions.retrieve(subscriptionId),
        )
      } catch (error) {
        if (isMissingStripeResource(error)) return null
        throw error
      }
    },

    findOrgById: (orgId) => findOrgBy('id', orgId),
    findOrgBySubscriptionId: (subscriptionId) =>
      findOrgBy('stripe_subscription_id', subscriptionId),
    findOrgByCustomerId: (customerId) =>
      findOrgBy('stripe_customer_id', customerId),

    async compareAndSetOrgBilling(expected, next) {
      const matching = supabase
        .from('orgs')
        .update(next)
        .eq('id', expected.id)
        .eq('tier', expected.tier)
      // PostgREST `eq.null` never matches; an unlinked org needs IS NULL.
      const guarded =
        expected.stripe_subscription_id === null
          ? matching.is('stripe_subscription_id', null)
          : matching.eq('stripe_subscription_id', expected.stripe_subscription_id)

      const { data, error } = await guarded.select('id')
      if (error) {
        throw new Error(`[stripe/sync] org billing update failed: ${error.message}`)
      }
      return (data?.length ?? 0) > 0
    },
  }
}
