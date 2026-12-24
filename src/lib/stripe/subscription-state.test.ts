import { describe, expect, it } from 'vitest'

import {
  isTerminalSubscriptionStatus,
  resolveSubscriptionTier,
} from './subscription-state'

describe('Stripe subscription state', () => {
  it('keeps configured paid tiers for active and trialing subscriptions', () => {
    expect(resolveSubscriptionTier('active', 'pro')).toBe('pro')
    expect(resolveSubscriptionTier('trialing', 'autonomous')).toBe('autonomous')
  })

  it('fails closed for unpaid or cancelled subscriptions', () => {
    expect(resolveSubscriptionTier('past_due', 'pro')).toBe('free')
    expect(resolveSubscriptionTier('unpaid', 'autonomous')).toBe('free')
    expect(resolveSubscriptionTier('canceled', 'pro')).toBe('free')
  })

  it('does not grant a paid tier from invalid metadata', () => {
    expect(resolveSubscriptionTier('active', 'enterprise')).toBe('free')
    expect(resolveSubscriptionTier('active', undefined)).toBe('free')
  })
})

describe('Stripe subscription tier from price ids', () => {
  const env = {
    STRIPE_PRO_PRICE_ID: 'price_pro',
    STRIPE_AUTONOMOUS_PRICE_ID: 'price_autonomous',
  }

  it('follows the subscribed price when a Billing Portal plan change leaves metadata stale', () => {
    // Pro -> Autonomous upgrade in the portal: metadata still says pro.
    expect(
      resolveSubscriptionTier('active', 'pro', ['price_autonomous'], env),
    ).toBe('autonomous')
    // Autonomous -> Pro downgrade in the portal: metadata still says autonomous.
    expect(
      resolveSubscriptionTier('active', 'autonomous', ['price_pro'], env),
    ).toBe('pro')
    expect(
      resolveSubscriptionTier('trialing', undefined, ['price_pro'], env),
    ).toBe('pro')
  })

  it('still fails closed on status even when the price is a paid one', () => {
    for (const status of ['past_due', 'unpaid', 'incomplete', 'paused', 'canceled', 'incomplete_expired']) {
      expect(
        resolveSubscriptionTier(status, 'autonomous', ['price_autonomous'], env),
      ).toBe('free')
    }
  })

  it('falls back to metadata only when no price matches the catalog', () => {
    expect(
      resolveSubscriptionTier('active', 'pro', ['price_legacy'], env),
    ).toBe('pro')
    expect(resolveSubscriptionTier('active', 'pro', [], env)).toBe('pro')
    expect(
      resolveSubscriptionTier('active', undefined, ['price_legacy'], env),
    ).toBe('free')
  })

  it('never matches a blank or unset catalog price id', () => {
    expect(
      resolveSubscriptionTier('active', undefined, [''], {
        STRIPE_PRO_PRICE_ID: '',
        STRIPE_AUTONOMOUS_PRICE_ID: '  ',
      }),
    ).toBe('free')
    expect(resolveSubscriptionTier('active', 'pro', ['price_pro'], {})).toBe('pro')
  })

  it('grants the highest tier when several catalog prices are on one subscription', () => {
    expect(
      resolveSubscriptionTier('active', 'pro', ['price_pro', 'price_autonomous'], env),
    ).toBe('autonomous')
  })

  it('tolerates whitespace around the configured price ids', () => {
    expect(
      resolveSubscriptionTier('active', undefined, ['price_autonomous'], {
        STRIPE_PRO_PRICE_ID: 'price_pro',
        STRIPE_AUTONOMOUS_PRICE_ID: ' price_autonomous\n',
      }),
    ).toBe('autonomous')
  })
})

describe('terminal subscription statuses', () => {
  it('treats only canceled and incomplete_expired as terminal', () => {
    expect(isTerminalSubscriptionStatus('canceled')).toBe(true)
    expect(isTerminalSubscriptionStatus('incomplete_expired')).toBe(true)
    for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']) {
      expect(isTerminalSubscriptionStatus(status)).toBe(false)
    }
  })
})
