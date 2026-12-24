import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'

import {
  createSubscriptionSyncDeps,
  isMissingStripeResource,
  toSubscriptionSnapshot,
} from './sync-subscription-deps'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'

type Call = [method: string, ...args: unknown[]]

/** Records the PostgREST query that was built and answers with `response`. */
function fakeSupabase(response: { data: unknown; error: unknown }) {
  const calls: Call[] = []
  const builder = {
    select: (...args: unknown[]) => (calls.push(['select', ...args]), builder),
    update: (...args: unknown[]) => (calls.push(['update', ...args]), builder),
    eq: (...args: unknown[]) => (calls.push(['eq', ...args]), builder),
    is: (...args: unknown[]) => (calls.push(['is', ...args]), builder),
    maybeSingle: () => (calls.push(['maybeSingle']), Promise.resolve(response)),
    then: (
      resolve: (value: typeof response) => unknown,
      reject: (reason: unknown) => unknown,
    ) => Promise.resolve(response).then(resolve, reject),
  }
  const client = {
    from: (table: string) => (calls.push(['from', table]), builder),
  } as unknown as SupabaseClient
  return { client, calls }
}

function fakeStripe(retrieve: (id: string) => Promise<unknown>) {
  return { subscriptions: { retrieve } } as unknown as Parameters<
    typeof createSubscriptionSyncDeps
  >[0]
}

const stripeSubscription = {
  id: 'sub_A',
  status: 'active',
  customer: 'cus_1',
  metadata: { org_id: ORG_ID, tier: 'pro' },
  items: { data: [{ price: { id: 'price_autonomous' } }] },
}

const noStripe = fakeStripe(async () => {
  throw new Error('unexpected Stripe call')
})

describe('toSubscriptionSnapshot', () => {
  it('reads the status, customer, metadata and every item price id', () => {
    expect(
      toSubscriptionSnapshot({
        ...stripeSubscription,
        items: {
          data: [{ price: { id: 'price_pro' } }, { price: { id: 'price_addon' } }],
        },
      }),
    ).toEqual({
      id: 'sub_A',
      status: 'active',
      customerId: 'cus_1',
      priceIds: ['price_pro', 'price_addon'],
      metadata: { org_id: ORG_ID, tier: 'pro' },
    })
  })

  it('accepts an expanded customer object and missing metadata', () => {
    expect(
      toSubscriptionSnapshot({
        ...stripeSubscription,
        customer: { id: 'cus_expanded' },
        metadata: null,
      }),
    ).toMatchObject({ customerId: 'cus_expanded', metadata: {} })
  })
})

describe('isMissingStripeResource', () => {
  it('recognises only the Stripe "no such object" error', () => {
    expect(isMissingStripeResource({ code: 'resource_missing', statusCode: 404 })).toBe(true)
    expect(isMissingStripeResource({ code: 'rate_limit', statusCode: 429 })).toBe(false)
    expect(isMissingStripeResource(new Error('socket hang up'))).toBe(false)
    expect(isMissingStripeResource(null)).toBe(false)
    expect(isMissingStripeResource('resource_missing')).toBe(false)
  })
})

describe('createSubscriptionSyncDeps: Stripe', () => {
  it('retrieves the live subscription as a snapshot', async () => {
    const requested: string[] = []
    const deps = createSubscriptionSyncDeps(
      fakeStripe(async (id) => {
        requested.push(id)
        return stripeSubscription
      }),
      fakeSupabase({ data: null, error: null }).client,
    )

    const snapshot = await deps.retrieveSubscription('sub_A')

    expect(requested).toEqual(['sub_A'])
    expect(snapshot).toMatchObject({ id: 'sub_A', priceIds: ['price_autonomous'] })
  })

  it('reports a subscription Stripe does not have as null', async () => {
    const deps = createSubscriptionSyncDeps(
      fakeStripe(async () => {
        throw Object.assign(new Error('No such subscription'), {
          code: 'resource_missing',
        })
      }),
      fakeSupabase({ data: null, error: null }).client,
    )

    await expect(deps.retrieveSubscription('sub_gone')).resolves.toBeNull()
  })

  it('lets every other Stripe failure propagate so the event is retried', async () => {
    const deps = createSubscriptionSyncDeps(
      fakeStripe(async () => {
        throw Object.assign(new Error('Too many requests'), { code: 'rate_limit' })
      }),
      fakeSupabase({ data: null, error: null }).client,
    )

    await expect(deps.retrieveSubscription('sub_A')).rejects.toThrow(
      'Too many requests',
    )
  })
})

describe('createSubscriptionSyncDeps: org lookups', () => {
  const row = { id: ORG_ID, tier: 'pro', stripe_subscription_id: 'sub_A' }

  it.each([
    ['findOrgById', 'id', ORG_ID],
    ['findOrgBySubscriptionId', 'stripe_subscription_id', 'sub_A'],
    ['findOrgByCustomerId', 'stripe_customer_id', 'cus_1'],
  ] as const)('%s filters orgs on %s', async (method, column, value) => {
    const { client, calls } = fakeSupabase({ data: row, error: null })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    const org = await deps[method](value)

    expect(org).toEqual(row)
    expect(calls).toEqual([
      ['from', 'orgs'],
      ['select', 'id, tier, stripe_subscription_id'],
      ['eq', column, value],
      ['maybeSingle'],
    ])
  })

  it('returns null when no org matches', async () => {
    const { client } = fakeSupabase({ data: null, error: null })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    await expect(deps.findOrgById(ORG_ID)).resolves.toBeNull()
  })

  it('throws on a database error instead of reporting "no org"', async () => {
    // Swallowing this would acknowledge the event and lose the change.
    const { client } = fakeSupabase({
      data: null,
      error: { message: 'connection refused' },
    })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    await expect(deps.findOrgBySubscriptionId('sub_A')).rejects.toThrow(
      'connection refused',
    )
  })
})

describe('createSubscriptionSyncDeps: compare-and-set', () => {
  const next = { tier: 'pro', stripe_subscription_id: 'sub_A' } as const

  it('matches an unlinked org with IS NULL, never "= null"', async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: ORG_ID }], error: null })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    const written = await deps.compareAndSetOrgBilling(
      { id: ORG_ID, tier: 'free', stripe_subscription_id: null },
      next,
    )

    expect(written).toBe(true)
    expect(calls).toEqual([
      ['from', 'orgs'],
      ['update', next],
      ['eq', 'id', ORG_ID],
      ['eq', 'tier', 'free'],
      ['is', 'stripe_subscription_id', null],
      ['select', 'id'],
    ])
  })

  it('matches a linked org on its current subscription id', async () => {
    const { client, calls } = fakeSupabase({ data: [{ id: ORG_ID }], error: null })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    await deps.compareAndSetOrgBilling(
      { id: ORG_ID, tier: 'pro', stripe_subscription_id: 'sub_A' },
      { tier: 'free', stripe_subscription_id: null },
    )

    expect(calls).toContainEqual(['eq', 'stripe_subscription_id', 'sub_A'])
    expect(calls).toContainEqual(['eq', 'tier', 'pro'])
    expect(calls.some(([method]) => method === 'is')).toBe(false)
  })

  it('reports false when the row no longer matched', async () => {
    const { client } = fakeSupabase({ data: [], error: null })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    await expect(
      deps.compareAndSetOrgBilling(
        { id: ORG_ID, tier: 'free', stripe_subscription_id: null },
        next,
      ),
    ).resolves.toBe(false)
  })

  it('throws on a database error', async () => {
    const { client } = fakeSupabase({
      data: null,
      error: { message: 'duplicate key value violates unique constraint' },
    })
    const deps = createSubscriptionSyncDeps(noStripe, client)

    await expect(
      deps.compareAndSetOrgBilling(
        { id: ORG_ID, tier: 'free', stripe_subscription_id: null },
        next,
      ),
    ).rejects.toThrow('duplicate key')
  })
})
