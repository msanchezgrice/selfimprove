import { describe, expect, it } from 'vitest'

import type { SubscriptionSyncResult } from './sync-subscription'
import {
  handleStripeWebhook,
  type StripeWebhookDeps,
  type StripeWebhookEvent,
} from './webhook'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'

const applied: SubscriptionSyncResult = {
  outcome: 'applied',
  orgId: ORG_ID,
  oldTier: 'free',
  newTier: 'pro',
  tierChanged: true,
}

const unchanged: SubscriptionSyncResult = {
  outcome: 'unchanged',
  orgId: ORG_ID,
  oldTier: 'pro',
  newTier: 'pro',
  tierChanged: false,
}

function event(type: string, object: Record<string, unknown>): StripeWebhookEvent {
  return { id: 'evt_1', type, data: { object } }
}

function setup(
  incoming: StripeWebhookEvent,
  overrides: Partial<StripeWebhookDeps> = {},
) {
  const calls = {
    constructEvent: [] as Array<{ body: string; signature: string; secret: string }>,
    sync: [] as string[],
    syncOptions: [] as unknown[],
    notify: [] as Array<[string, string, string]>,
    errors: [] as unknown[][],
  }
  const deps: StripeWebhookDeps = {
    webhookSecret: 'whsec_test',
    constructEvent: (body, signature, secret) => {
      calls.constructEvent.push({ body, signature, secret })
      return incoming
    },
    syncSubscription: async (subscriptionId, options) => {
      calls.sync.push(subscriptionId)
      calls.syncOptions.push(options)
      return applied
    },
    notifyTierChanged: async (orgId, oldTier, newTier) => {
      calls.notify.push([orgId, oldTier, newTier])
    },
    logError: (...args) => calls.errors.push(args),
    ...overrides,
  }
  return { deps, calls }
}

const request = { body: '{"raw":"payload"}', signature: 't=1,v1=abc' }
const subscriptionUpdated = event('customer.subscription.updated', { id: 'sub_A' })

describe('handleStripeWebhook: verification', () => {
  it('rejects a request without a signature header', async () => {
    const { deps, calls } = setup(subscriptionUpdated)

    const result = await handleStripeWebhook({ ...request, signature: null }, deps)

    expect(result).toEqual({ status: 400, body: { error: 'Missing signature' } })
    expect(calls.constructEvent).toHaveLength(0)
    expect(calls.sync).toHaveLength(0)
  })

  it.each([undefined, '', '   '])(
    'answers 500 and never processes when the webhook secret is %j',
    async (webhookSecret) => {
      const { deps, calls } = setup(subscriptionUpdated, { webhookSecret })

      const result = await handleStripeWebhook(request, deps)

      expect(result).toEqual({
        status: 500,
        body: { error: 'Webhook secret not configured' },
      })
      expect(calls.constructEvent).toHaveLength(0)
      expect(calls.sync).toHaveLength(0)
      expect(String(calls.errors[0]?.[0])).toContain(
        'STRIPE_WEBHOOK_SECRET is not configured',
      )
    },
  )

  it('verifies the untouched raw body against the signature and secret', async () => {
    const { deps, calls } = setup(subscriptionUpdated)

    await handleStripeWebhook(request, deps)

    expect(calls.constructEvent).toEqual([
      { body: '{"raw":"payload"}', signature: 't=1,v1=abc', secret: 'whsec_test' },
    ])
  })

  it('answers 400 when signature verification fails', async () => {
    const { deps, calls } = setup(subscriptionUpdated, {
      constructEvent: () => {
        throw new Error('No signatures found matching the expected signature')
      },
    })

    const result = await handleStripeWebhook(request, deps)

    expect(result).toEqual({ status: 400, body: { error: 'Invalid signature' } })
    expect(calls.sync).toHaveLength(0)
  })
})

describe('handleStripeWebhook: dispatch', () => {
  it('syncs the subscription of a completed subscription checkout', async () => {
    const { deps, calls } = setup(
      event('checkout.session.completed', {
        mode: 'subscription',
        subscription: 'sub_A',
        // Must not be trusted: the tier comes from the live subscription.
        metadata: { org_id: ORG_ID, tier: 'autonomous' },
      }),
    )

    const result = await handleStripeWebhook(request, deps)

    expect(calls.sync).toEqual(['sub_A'])
    expect(result).toEqual({ status: 200, body: { received: true } })
  })

  it('reads the id from an expanded checkout subscription object', async () => {
    const { deps, calls } = setup(
      event('checkout.session.completed', {
        mode: 'subscription',
        subscription: { id: 'sub_A', status: 'active' },
      }),
    )

    await handleStripeWebhook(request, deps)

    expect(calls.sync).toEqual(['sub_A'])
  })

  it.each([
    ['a one-off payment session', { mode: 'payment', subscription: null }],
    ['a setup session', { mode: 'setup', subscription: 'sub_A' }],
    ['a session without a subscription', { mode: 'subscription', subscription: null }],
  ])('does not sync for %s', async (_label, object) => {
    const { deps, calls } = setup(event('checkout.session.completed', object))

    const result = await handleStripeWebhook(request, deps)

    expect(calls.sync).toHaveLength(0)
    expect(result.status).toBe(200)
  })

  it.each([
    // Only the signed "deleted" event may turn a Stripe lookup miss into a
    // cancellation; for anything else a miss proves nothing.
    ['customer.subscription.updated', false],
    ['customer.subscription.deleted', true],
  ])('syncs the subscription for %s', async (type, missingMeansCanceled) => {
    const { deps, calls } = setup(
      event(type, { id: 'sub_A', status: 'canceled', metadata: { tier: 'pro' } }),
    )

    const result = await handleStripeWebhook(request, deps)

    expect(calls.sync).toEqual(['sub_A'])
    expect(calls.syncOptions).toEqual([{ missingMeansCanceled }])
    expect(result).toEqual({ status: 200, body: { received: true } })
  })

  it('does not let a checkout event turn a Stripe lookup miss into a cancellation', async () => {
    const { deps, calls } = setup(
      event('checkout.session.completed', { mode: 'subscription', subscription: 'sub_A' }),
    )

    await handleStripeWebhook(request, deps)

    expect(calls.syncOptions).toEqual([{ missingMeansCanceled: false }])
  })

  it('acknowledges event types it does not handle', async () => {
    const { deps, calls } = setup(event('invoice.paid', { id: 'in_1' }))

    const result = await handleStripeWebhook(request, deps)

    expect(calls.sync).toHaveLength(0)
    expect(result).toEqual({ status: 200, body: { received: true } })
  })
})

describe('handleStripeWebhook: notifications', () => {
  it('announces a tier change once it has actually been applied', async () => {
    const { deps, calls } = setup(subscriptionUpdated)

    await handleStripeWebhook(request, deps)

    expect(calls.notify).toEqual([[ORG_ID, 'free', 'pro']])
  })

  it('does not re-announce on a replayed event', async () => {
    const { deps, calls } = setup(subscriptionUpdated, {
      syncSubscription: async () => unchanged,
    })

    await handleStripeWebhook(request, deps)

    expect(calls.notify).toHaveLength(0)
  })

  it('does not announce when the link changes but the tier does not', async () => {
    const { deps, calls } = setup(subscriptionUpdated, {
      syncSubscription: async () => ({
        ...applied,
        oldTier: 'free',
        newTier: 'free',
        tierChanged: false,
      }),
    })

    await handleStripeWebhook(request, deps)

    expect(calls.notify).toHaveLength(0)
  })

  it('does not announce for an ignored event', async () => {
    const { deps, calls } = setup(subscriptionUpdated, {
      syncSubscription: async () => ({
        outcome: 'ignored',
        reason: 'not_current_subscription',
        orgId: ORG_ID,
      }),
    })

    const result = await handleStripeWebhook(request, deps)

    expect(calls.notify).toHaveLength(0)
    expect(result.status).toBe(200)
  })

  it('still acknowledges the event when the notification fails', async () => {
    const { deps, calls } = setup(subscriptionUpdated, {
      notifyTierChanged: async () => {
        throw new Error('mail provider down')
      },
    })

    const result = await handleStripeWebhook(request, deps)

    // The billing state is already saved; a retry could not re-send anyway.
    expect(result).toEqual({ status: 200, body: { received: true } })
    expect(calls.errors).toHaveLength(1)
  })
})

describe('handleStripeWebhook: handler failures', () => {
  it('answers 500 JSON so Stripe retries, and logs the event id and type', async () => {
    const failure = new Error('connection to database lost: secret-dsn')
    const { deps, calls } = setup(subscriptionUpdated, {
      syncSubscription: async () => {
        throw failure
      },
    })

    const result = await handleStripeWebhook(request, deps)

    expect(result).toEqual({
      status: 500,
      body: { error: 'Webhook handler failed' },
    })
    expect(calls.errors).toHaveLength(1)
    const logged = calls.errors[0]
    expect(String(logged[0])).toContain('evt_1')
    expect(String(logged[0])).toContain('customer.subscription.updated')
    expect(logged).toContain(failure)
  })
})
