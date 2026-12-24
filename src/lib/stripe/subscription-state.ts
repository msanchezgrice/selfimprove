import type { TierName } from '@/lib/constants/tiers'

type PriceCatalogEnvironment = {
  STRIPE_PRO_PRICE_ID?: string
  STRIPE_AUTONOMOUS_PRICE_ID?: string
}

/**
 * A terminal subscription can never become billable again, so it is the only
 * state in which an org may be unlinked from it (and allowed to start a new
 * checkout). Everything else -- including past_due, unpaid, incomplete and
 * paused -- can still recover and must stay linked.
 */
export function isTerminalSubscriptionStatus(status: string): boolean {
  return status === 'canceled' || status === 'incomplete_expired'
}

function tierFromPriceIds(
  priceIds: readonly string[],
  env: PriceCatalogEnvironment,
): TierName | null {
  const proPriceId = env.STRIPE_PRO_PRICE_ID?.trim()
  const autonomousPriceId = env.STRIPE_AUTONOMOUS_PRICE_ID?.trim()

  // Highest tier wins if a subscription somehow carries both prices.
  if (autonomousPriceId && priceIds.includes(autonomousPriceId)) {
    return 'autonomous'
  }
  if (proPriceId && priceIds.includes(proPriceId)) {
    return 'pro'
  }
  return null
}

/**
 * Resolve the tier a subscription entitles an org to.
 *
 * The subscribed price is the source of truth: plan changes made in the Stripe
 * Billing Portal swap the price but never touch `metadata.tier`, which is only
 * written once at checkout. Metadata is a fallback for subscriptions whose
 * price is not in the configured catalog.
 */
export function resolveSubscriptionTier(
  status: string,
  metadataTier: string | undefined,
  priceIds: readonly string[] = [],
  env: PriceCatalogEnvironment = process.env as PriceCatalogEnvironment,
): TierName {
  if (status !== 'active' && status !== 'trialing') {
    return 'free'
  }

  const priceTier = tierFromPriceIds(priceIds, env)
  if (priceTier) return priceTier

  return metadataTier === 'pro' || metadataTier === 'autonomous'
    ? metadataTier
    : 'free'
}
