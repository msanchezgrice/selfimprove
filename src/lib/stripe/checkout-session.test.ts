import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'

import {
  createCheckoutDeps,
  startCheckout,
  type CheckoutDeps,
  type CheckoutOrg,
} from './checkout-session'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'
const USER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const MANAGE_BILLING = 'Use Manage Billing to change an existing subscription.'

function org(overrides: Partial<CheckoutOrg> = {}): CheckoutOrg {
  return {
    id: ORG_ID,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    ...overrides,
  }
}

function input(orgOverrides: Partial<CheckoutOrg> = {}) {
  return {
    org: org(orgOverrides),
    user: { id: USER_ID, email: 'founder@example.com' },
    tier: 'pro' as const,
    priceId: 'price_pro',
    appUrl: 'https://shipsitself.test',
  }
}

function setup(overrides: Partial<CheckoutDeps> = {}) {
  const calls = {
    createCustomer: [] as unknown[][],
    saveCustomerId: [] as unknown[][],
    listSubscriptions: [] as string[],
    createSession: [] as Array<Record<string, unknown>>,
    errors: [] as unknown[][],
  }
  const deps: CheckoutDeps = {
    createCustomer: async (...args) => {
      calls.createCustomer.push(args)
      return { id: 'cus_new' }
    },
    saveCustomerId: async (...args) => {
      calls.saveCustomerId.push(args)
      return true
    },
    listSubscriptions: async (customerId) => {
      calls.listSubscriptions.push(customerId)
      return { data: [] }
    },
    createSession: async (params) => {
      calls.createSession.push(params)
      return { url: 'https://checkout.stripe.test/c/pay_1' }
    },
    logError: (...args) => calls.errors.push(args),
    ...overrides,
  }
  return { deps, calls }
}

describe('startCheckout: first-time customer', () => {
  it('creates the Stripe customer idempotently per org and saves it', async () => {
    const { deps, calls } = setup()

    const result = await startCheckout(input(), deps)

    expect(calls.createCustomer).toEqual([
      [
        {
          email: 'founder@example.com',
          metadata: { org_id: ORG_ID, user_id: USER_ID },
        },
        // A double-click must resolve to the same Stripe customer.
        { idempotencyKey: `org-customer-${ORG_ID}` },
      ],
    ])
    expect(calls.saveCustomerId).toEqual([[ORG_ID, 'cus_new']])
    expect(result).toEqual({
      status: 200,
      body: { url: 'https://checkout.stripe.test/c/pay_1' },
    })
  })

  it('creates the session with the unchanged pricing, trial, URLs and promo codes', async () => {
    const { deps, calls } = setup()

    await startCheckout(input(), deps)

    expect(calls.listSubscriptions).toEqual([])
    expect(calls.createSession).toEqual([
      {
        customer: 'cus_new',
        mode: 'subscription',
        line_items: [{ price: 'price_pro', quantity: 1 }],
        metadata: { org_id: ORG_ID, tier: 'pro' },
        subscription_data: {
          trial_period_days: 14,
          metadata: { org_id: ORG_ID, tier: 'pro' },
        },
        allow_promotion_codes: true,
        success_url: 'https://shipsitself.test/dashboard?billing=success',
        cancel_url: 'https://shipsitself.test/dashboard?billing=cancelled',
      },
    ])
  })

  it.each([
    ['reports failure', async () => false],
    [
      'throws',
      async () => {
        throw new Error('service role key missing')
      },
    ],
  ])('answers 500 and creates no session when saving the customer %s', async (_label, saveCustomerId) => {
    const { deps, calls } = setup({ saveCustomerId })

    const result = await startCheckout(input(), deps)

    expect(result).toEqual({
      status: 500,
      body: { error: 'Unable to save billing customer' },
    })
    expect(calls.createSession).toHaveLength(0)
  })
})

describe('startCheckout: double-subscription guard', () => {
  it('refuses when the org is already linked to a subscription, without calling Stripe', async () => {
    const { deps, calls } = setup()

    const result = await startCheckout(
      input({ stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_A' }),
      deps,
    )

    expect(result).toEqual({ status: 409, body: { error: MANAGE_BILLING } })
    expect(calls.listSubscriptions).toHaveLength(0)
    expect(calls.createSession).toHaveLength(0)
  })

  it.each(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'])(
    'refuses when Stripe already has a %s subscription the webhook has not linked yet',
    async (status) => {
      const { deps, calls } = setup({
        listSubscriptions: async () => ({ data: [{ status }] }),
      })

      const result = await startCheckout(input({ stripe_customer_id: 'cus_1' }), deps)

      expect(result).toEqual({ status: 409, body: { error: MANAGE_BILLING } })
      expect(calls.createCustomer).toHaveLength(0)
      expect(calls.createSession).toHaveLength(0)
    },
  )

  it('finds a live subscription behind newer dead ones', async () => {
    const { deps, calls } = setup({
      listSubscriptions: async () => ({
        data: [
          { status: 'incomplete_expired' },
          { status: 'canceled' },
          { status: 'past_due' },
        ],
      }),
    })

    const result = await startCheckout(input({ stripe_customer_id: 'cus_1' }), deps)

    expect(result.status).toBe(409)
    expect(calls.createSession).toHaveLength(0)
  })

  it('allows a returning customer whose subscriptions are all over, without a second trial', async () => {
    const { deps, calls } = setup({
      listSubscriptions: async (customerId) => {
        calls.listSubscriptions.push(customerId)
        return { data: [{ status: 'canceled' }, { status: 'incomplete_expired' }] }
      },
    })

    const result = await startCheckout(input({ stripe_customer_id: 'cus_1' }), deps)

    expect(result.status).toBe(200)
    expect(calls.listSubscriptions).toEqual(['cus_1'])
    expect(calls.createCustomer).toHaveLength(0)
    expect(calls.createSession[0]).toMatchObject({
      customer: 'cus_1',
      subscription_data: { metadata: { org_id: ORG_ID, tier: 'pro' } },
    })
    expect(calls.createSession[0].subscription_data).not.toHaveProperty(
      'trial_period_days',
    )
  })

  it('still offers the trial to an existing customer that never subscribed', async () => {
    const { deps, calls } = setup()

    await startCheckout(input({ stripe_customer_id: 'cus_1' }), deps)

    expect(calls.createSession[0].subscription_data).toMatchObject({
      trial_period_days: 14,
    })
  })
})

describe('startCheckout: Stripe failures', () => {
  const stripeError = new Error('Invalid API Key provided: sk_live_****abcd')

  it.each([
    ['creating the customer', {}, { createCustomer: async () => { throw stripeError } }],
    [
      'listing subscriptions',
      { stripe_customer_id: 'cus_1' },
      { listSubscriptions: async () => { throw stripeError } },
    ],
    ['creating the session', {}, { createSession: async () => { throw stripeError } }],
  ] as Array<[string, Partial<CheckoutOrg>, Partial<CheckoutDeps>]>)(
    'answers a 502 JSON error without Stripe text when %s fails',
    async (_label, orgOverrides, depOverrides) => {
      const { deps, calls } = setup(depOverrides)

      const result = await startCheckout(input(orgOverrides), deps)

      expect(result.status).toBe(502)
      expect(result.body).toEqual({
        error: 'Unable to reach the billing provider. Please try again.',
      })
      expect(JSON.stringify(result.body)).not.toContain('sk_live')
      // The detail is kept for the server log only.
      expect(calls.errors).toHaveLength(1)
      expect(calls.errors[0]).toContain(stripeError)
    },
  )

  it('answers 502 when Stripe returns a session without a URL', async () => {
    const { deps, calls } = setup({ createSession: async () => ({ url: null }) })

    const result = await startCheckout(input(), deps)

    expect(result.status).toBe(502)
    expect(result.body).toHaveProperty('error')
    expect(calls.errors).toHaveLength(1)
  })
})

describe('createCheckoutDeps', () => {
  type Call = [method: string, ...args: unknown[]]

  function fakeStripe() {
    const calls: Call[] = []
    const stripe = {
      customers: {
        create: async (...args: unknown[]) => (
          calls.push(['customers.create', ...args]), { id: 'cus_new' }
        ),
      },
      subscriptions: {
        list: async (...args: unknown[]) => (
          calls.push(['subscriptions.list', ...args]), { data: [{ status: 'active' }] }
        ),
      },
      checkout: {
        sessions: {
          create: async (...args: unknown[]) => (
            calls.push(['checkout.sessions.create', ...args]), { url: 'https://c' }
          ),
        },
      },
    }
    return { stripe, calls }
  }

  function fakeAdmin(error: { message: string } | null = null) {
    const calls: Call[] = []
    const builder = {
      update: (...args: unknown[]) => (calls.push(['update', ...args]), builder),
      eq: (...args: unknown[]) => (calls.push(['eq', ...args]), builder),
      then: (
        resolve: (value: { error: typeof error }) => unknown,
        reject: (reason: unknown) => unknown,
      ) => Promise.resolve({ error }).then(resolve, reject),
    }
    const client = {
      from: (table: string) => (calls.push(['from', table]), builder),
    } as unknown as SupabaseClient
    return { client, calls }
  }

  const unusedAdmin = () => {
    throw new Error('admin client must not be created')
  }

  it('lists every subscription state in one round trip', async () => {
    const { stripe, calls } = fakeStripe()

    const result = await createCheckoutDeps(() => stripe, unusedAdmin).listSubscriptions('cus_1')

    expect(calls).toEqual([
      ['subscriptions.list', { customer: 'cus_1', status: 'all', limit: 100 }],
    ])
    expect(result.data).toEqual([{ status: 'active' }])
  })

  it('passes the idempotency key to Stripe as a request option', async () => {
    const { stripe, calls } = fakeStripe()
    const params = { email: 'founder@example.com', metadata: { org_id: ORG_ID, user_id: USER_ID } }

    await createCheckoutDeps(() => stripe, unusedAdmin).createCustomer(params, {
      idempotencyKey: `org-customer-${ORG_ID}`,
    })

    expect(calls).toEqual([
      ['customers.create', params, { idempotencyKey: `org-customer-${ORG_ID}` }],
    ])
  })

  it('saves the customer id on exactly the resolved org through the admin client', async () => {
    const { stripe } = fakeStripe()
    const admin = fakeAdmin()

    const saved = await createCheckoutDeps(() => stripe, () => admin.client).saveCustomerId(
      ORG_ID,
      'cus_new',
    )

    expect(saved).toBe(true)
    expect(admin.calls).toEqual([
      ['from', 'orgs'],
      ['update', { stripe_customer_id: 'cus_new' }],
      ['eq', 'id', ORG_ID],
    ])
  })

  it('reports a failed save instead of throwing', async () => {
    const { stripe } = fakeStripe()
    const admin = fakeAdmin({ message: 'permission denied for table orgs' })

    await expect(
      createCheckoutDeps(() => stripe, () => admin.client).saveCustomerId(ORG_ID, 'cus_new'),
    ).resolves.toBe(false)
  })
})
