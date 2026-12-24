import { describe, expect, it } from 'vitest'

import {
  syncSubscription,
  type OrgBillingState,
  type SubscriptionSnapshot,
  type SubscriptionSyncDeps,
} from './sync-subscription'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'
const OTHER_ORG_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

const env = {
  STRIPE_PRO_PRICE_ID: 'price_pro',
  STRIPE_AUTONOMOUS_PRICE_ID: 'price_autonomous',
}

type FakeOrg = OrgBillingState & { stripe_customer_id: string | null }

function org(overrides: Partial<FakeOrg> = {}): FakeOrg {
  return {
    id: ORG_ID,
    tier: 'free',
    stripe_customer_id: 'cus_1',
    stripe_subscription_id: null,
    ...overrides,
  }
}

function subscription(
  overrides: Partial<SubscriptionSnapshot> = {},
): SubscriptionSnapshot {
  return {
    id: 'sub_A',
    status: 'active',
    customerId: 'cus_1',
    priceIds: ['price_pro'],
    metadata: { org_id: ORG_ID, tier: 'pro' },
    ...overrides,
  }
}

/** Small in-memory stand-in for Stripe + the orgs table. */
function harness(orgs: FakeOrg[], subscriptions: SubscriptionSnapshot[]) {
  const live = new Map(subscriptions.map((s) => [s.id, s]))
  const calls = {
    retrieve: [] as string[],
    findById: [] as string[],
    writes: [] as Array<{ orgId: string; tier: string; stripe_subscription_id: string | null }>,
    warnings: [] as string[],
  }
  // Runs once, just before the next compare-and-set, to simulate a racing writer.
  let beforeNextWrite: (() => void) | null = null

  const view = (o: FakeOrg | undefined): OrgBillingState | null =>
    o
      ? { id: o.id, tier: o.tier, stripe_subscription_id: o.stripe_subscription_id }
      : null

  const deps: SubscriptionSyncDeps = {
    env,
    warn: (message) => calls.warnings.push(message),
    retrieveSubscription: async (id) => {
      calls.retrieve.push(id)
      return live.get(id) ?? null
    },
    findOrgById: async (id) => {
      calls.findById.push(id)
      return view(orgs.find((o) => o.id === id))
    },
    findOrgBySubscriptionId: async (id) =>
      view(orgs.find((o) => o.stripe_subscription_id === id)),
    findOrgByCustomerId: async (id) =>
      view(orgs.find((o) => o.stripe_customer_id === id)),
    compareAndSetOrgBilling: async (expected, next) => {
      const hook = beforeNextWrite
      beforeNextWrite = null
      hook?.()

      const row = orgs.find((o) => o.id === expected.id)
      if (
        !row ||
        row.tier !== expected.tier ||
        row.stripe_subscription_id !== expected.stripe_subscription_id
      ) {
        return false
      }
      row.tier = next.tier
      row.stripe_subscription_id = next.stripe_subscription_id
      calls.writes.push({ orgId: row.id, ...next })
      return true
    },
  }

  return {
    deps,
    calls,
    orgs,
    setSubscription: (s: SubscriptionSnapshot) => live.set(s.id, s),
    removeSubscription: (id: string) => live.delete(id),
    raceBeforeNextWrite: (fn: () => void) => {
      beforeNextWrite = fn
    },
  }
}

describe('syncSubscription', () => {
  it('re-fetches the subscription and links an active one, taking the tier from its price', async () => {
    const h = harness(
      [org()],
      // Metadata says pro, the live price says autonomous: the price wins.
      [subscription({ priceIds: ['price_autonomous'] })],
    )

    const result = await syncSubscription('sub_A', h.deps)

    expect(h.calls.retrieve).toEqual(['sub_A'])
    expect(h.orgs[0]).toMatchObject({
      tier: 'autonomous',
      stripe_subscription_id: 'sub_A',
    })
    expect(result).toEqual({
      outcome: 'applied',
      orgId: ORG_ID,
      oldTier: 'free',
      newTier: 'autonomous',
      tierChanged: true,
    })
  })

  it('is a no-op on replay: no second write and no tier change reported', async () => {
    const h = harness([org()], [subscription()])

    await syncSubscription('sub_A', h.deps)
    const replay = await syncSubscription('sub_A', h.deps)

    expect(h.calls.writes).toHaveLength(1)
    expect(replay).toEqual({
      outcome: 'unchanged',
      orgId: ORG_ID,
      oldTier: 'pro',
      newTier: 'pro',
      tierChanged: false,
    })
  })

  it('does not re-grant a paid tier when a checkout event is retried after cancellation', async () => {
    // First delivery of checkout.session.completed failed; by the time Stripe
    // retries it the customer has cancelled.
    const h = harness([org()], [subscription({ status: 'canceled' })])

    const result = await syncSubscription('sub_A', h.deps)

    expect(h.orgs[0]).toMatchObject({ tier: 'free', stripe_subscription_id: null })
    expect(h.calls.writes).toHaveLength(0)
    expect(result).toMatchObject({ outcome: 'unchanged', tierChanged: false })
  })

  it('leaves an org alone when a dead subscription it is not linked to shows up late', async () => {
    // A comped org (paid tier set by hand, no subscription) or one that has
    // since moved on: a replayed event for a long-canceled subscription has
    // nothing to clean up and must not take the plan away.
    const orgs = [org({ tier: 'pro', stripe_subscription_id: null })]
    const { deps, calls } = harness(orgs, [subscription({ status: 'canceled' })])

    const result = await syncSubscription('sub_A', deps)

    expect(result).toMatchObject({ outcome: 'ignored', reason: 'not_current_subscription' })
    expect(calls.writes).toEqual([])
    expect(orgs[0].tier).toBe('pro')
  })

  it('ignores an event about an old subscription when the org is on a different one', async () => {
    const h = harness(
      [org({ tier: 'autonomous', stripe_subscription_id: 'sub_B' })],
      [
        subscription({ id: 'sub_A', status: 'canceled' }),
        subscription({ id: 'sub_B', priceIds: ['price_autonomous'] }),
      ],
    )

    const result = await syncSubscription('sub_A', h.deps)

    expect(h.orgs[0]).toMatchObject({
      tier: 'autonomous',
      stripe_subscription_id: 'sub_B',
    })
    expect(h.calls.writes).toHaveLength(0)
    expect(result).toEqual({
      outcome: 'ignored',
      reason: 'not_current_subscription',
      orgId: ORG_ID,
    })
    expect(h.calls.warnings).toHaveLength(1)
    expect(h.calls.warnings[0]).toContain('sub_A')
    expect(h.calls.warnings[0]).toContain('sub_B')
  })

  it.each(['past_due', 'unpaid', 'incomplete', 'paused'])(
    'drops to free but keeps the subscription linked while it is %s',
    async (status) => {
      const h = harness(
        [org({ tier: 'pro', stripe_subscription_id: 'sub_A' })],
        [subscription({ status })],
      )

      const result = await syncSubscription('sub_A', h.deps)

      // Still linked, so checkout keeps refusing a second subscription.
      expect(h.orgs[0]).toMatchObject({
        tier: 'free',
        stripe_subscription_id: 'sub_A',
      })
      expect(result).toMatchObject({
        outcome: 'applied',
        oldTier: 'pro',
        newTier: 'free',
        tierChanged: true,
      })
    },
  )

  it('restores the paid tier when a past_due subscription recovers', async () => {
    const h = harness(
      [org({ tier: 'free', stripe_subscription_id: 'sub_A' })],
      [subscription({ status: 'active' })],
    )

    const result = await syncSubscription('sub_A', h.deps)

    expect(h.orgs[0]).toMatchObject({ tier: 'pro', stripe_subscription_id: 'sub_A' })
    expect(result).toMatchObject({ oldTier: 'free', newTier: 'pro', tierChanged: true })
  })

  it.each(['canceled', 'incomplete_expired'])(
    'unlinks the subscription and drops to free once it is %s',
    async (status) => {
      const h = harness(
        [org({ tier: 'pro', stripe_subscription_id: 'sub_A' })],
        [subscription({ status })],
      )

      const result = await syncSubscription('sub_A', h.deps)

      expect(h.orgs[0]).toMatchObject({ tier: 'free', stripe_subscription_id: null })
      expect(result).toMatchObject({
        outcome: 'applied',
        oldTier: 'pro',
        newTier: 'free',
        tierChanged: true,
      })
    },
  )

  it('follows a Billing Portal plan change on the current subscription', async () => {
    const h = harness(
      [org({ tier: 'pro', stripe_subscription_id: 'sub_A' })],
      [subscription({ priceIds: ['price_autonomous'] })],
    )

    const result = await syncSubscription('sub_A', h.deps)

    expect(h.orgs[0].tier).toBe('autonomous')
    expect(result).toMatchObject({
      oldTier: 'pro',
      newTier: 'autonomous',
      tierChanged: true,
    })
  })

  it('reports the tier change even if the store mutates the row object it returned', async () => {
    const h = harness([org()], [subscription()])
    // A store that hands out its live row rather than a copy.
    h.deps.findOrgById = async () => h.orgs[0]

    const result = await syncSubscription('sub_A', h.deps)

    expect(result).toMatchObject({
      outcome: 'applied',
      oldTier: 'free',
      newTier: 'pro',
      tierChanged: true,
    })
  })

  describe('subscription missing from Stripe', () => {
    // Only a signed customer.subscription.deleted event is allowed to say
    // "missing means gone"; see the webhook handler.
    const deleted = { missingMeansCanceled: true }

    it('treats it as canceled for the org still linked to it when the event says it was deleted', async () => {
      const h = harness([org({ tier: 'pro', stripe_subscription_id: 'sub_gone' })], [])

      const result = await syncSubscription('sub_gone', h.deps, deleted)

      expect(h.orgs[0]).toMatchObject({ tier: 'free', stripe_subscription_id: null })
      expect(result).toMatchObject({
        outcome: 'applied',
        oldTier: 'pro',
        newTier: 'free',
        tierChanged: true,
      })
    })

    it('is ignored when no org is linked to it', async () => {
      const h = harness(
        [org({ tier: 'pro', stripe_subscription_id: 'sub_B' })],
        [subscription({ id: 'sub_B' })],
      )

      const result = await syncSubscription('sub_gone', h.deps, deleted)

      expect(h.orgs[0]).toMatchObject({ tier: 'pro', stripe_subscription_id: 'sub_B' })
      expect(result).toEqual({ outcome: 'ignored', reason: 'org_not_found' })
    })

    it('never downgrades on a lookup miss alone (e.g. a Stripe key for the wrong account or mode)', async () => {
      const h = harness([org({ tier: 'pro', stripe_subscription_id: 'sub_gone' })], [])

      const result = await syncSubscription('sub_gone', h.deps)

      expect(h.orgs[0]).toMatchObject({ tier: 'pro', stripe_subscription_id: 'sub_gone' })
      expect(h.calls.writes).toHaveLength(0)
      expect(result).toEqual({ outcome: 'ignored', reason: 'subscription_not_found' })
      expect(h.calls.warnings).toHaveLength(1)
      expect(h.calls.warnings[0]).toContain('sub_gone')
    })
  })

  describe('org lookup', () => {
    it('falls back to the linked subscription id when metadata has no org id', async () => {
      const h = harness(
        [org({ tier: 'pro', stripe_customer_id: null, stripe_subscription_id: 'sub_A' })],
        [subscription({ metadata: {}, priceIds: ['price_autonomous'] })],
      )

      await syncSubscription('sub_A', h.deps)

      expect(h.orgs[0].tier).toBe('autonomous')
    })

    it('falls back to the Stripe customer id last', async () => {
      const h = harness([org()], [subscription({ metadata: {} })])

      const result = await syncSubscription('sub_A', h.deps)

      expect(h.orgs[0]).toMatchObject({ tier: 'pro', stripe_subscription_id: 'sub_A' })
      expect(result).toMatchObject({ outcome: 'applied', orgId: ORG_ID })
    })

    it('falls through when the metadata org id matches no org', async () => {
      const h = harness(
        [org()],
        [subscription({ metadata: { org_id: OTHER_ORG_ID } })],
      )

      const result = await syncSubscription('sub_A', h.deps)

      expect(result).toMatchObject({ outcome: 'applied', orgId: ORG_ID })
    })

    it('never queries the uuid column with a malformed metadata org id', async () => {
      const h = harness(
        [org()],
        [subscription({ metadata: { org_id: 'not-a-uuid' } })],
      )

      const result = await syncSubscription('sub_A', h.deps)

      expect(h.calls.findById).toEqual([])
      expect(result).toMatchObject({ outcome: 'applied', orgId: ORG_ID })
    })

    it('is ignored when no org can be found', async () => {
      const h = harness(
        [org({ id: OTHER_ORG_ID, stripe_customer_id: 'cus_other' })],
        [subscription({ metadata: {} })],
      )

      const result = await syncSubscription('sub_A', h.deps)

      expect(h.calls.writes).toHaveLength(0)
      expect(result).toEqual({ outcome: 'ignored', reason: 'org_not_found' })
    })
  })

  describe('concurrent deliveries', () => {
    it('re-converges instead of overwriting when another delivery wrote first', async () => {
      const h = harness([org()], [subscription()])
      // Between our read and our write, a parallel delivery of the same event
      // links the subscription.
      h.raceBeforeNextWrite(() => {
        h.orgs[0].tier = 'pro'
        h.orgs[0].stripe_subscription_id = 'sub_A'
      })

      const result = await syncSubscription('sub_A', h.deps)

      expect(h.calls.writes).toHaveLength(0)
      // The other delivery made the change, so this one must not announce it.
      expect(result).toMatchObject({ outcome: 'unchanged', tierChanged: false })
    })

    it('re-fetches Stripe on retry so a cancellation that raced in is not lost', async () => {
      const h = harness([org()], [subscription()])
      h.raceBeforeNextWrite(() => {
        // A newer delivery saw the cancellation, and the subscription is now dead.
        h.setSubscription(subscription({ status: 'canceled' }))
        h.orgs[0].stripe_subscription_id = 'sub_A'
      })

      await syncSubscription('sub_A', h.deps)

      expect(h.calls.retrieve).toEqual(['sub_A', 'sub_A'])
      expect(h.orgs[0]).toMatchObject({ tier: 'free', stripe_subscription_id: null })
    })

    it('throws so Stripe retries when it cannot converge', async () => {
      const h = harness([org()], [subscription()])
      h.deps.compareAndSetOrgBilling = async () => false

      await expect(syncSubscription('sub_A', h.deps)).rejects.toThrow(
        /could not converge/i,
      )
    })
  })
})
