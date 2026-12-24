import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createClient, createAdminClient, getStripe } = vi.hoisted(() => ({
  createClient: vi.fn(),
  createAdminClient: vi.fn(),
  getStripe: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/stripe/client', () => ({ getStripe }))

import { POST } from './route'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'
const USER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

type OrgBilling = {
  id: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
}

/** The signed-in (RLS-bound) client: auth plus the membership lookup. */
function sessionClient(user: { id: string; email: string } | null, org: OrgBilling | null) {
  const tables: string[] = []
  const membership = {
    select: () => membership,
    eq: () => membership,
    limit: () => membership,
    single: async () => ({
      data: org ? { org_id: org.id, orgs: org } : null,
      error: null,
    }),
  }
  return {
    tables,
    client: {
      auth: { getUser: async () => ({ data: { user } }) },
      from: (table: string) => {
        tables.push(table)
        if (table !== 'org_members') {
          throw new Error(`session client must not touch ${table}`)
        }
        return membership
      },
    },
  }
}

/** The service-role client: records the one write checkout is allowed. */
function adminClient() {
  const writes: Array<{ table: string; values: unknown; filters: unknown[][] }> = []
  return {
    writes,
    client: {
      from: (table: string) => {
        const write = { table, values: undefined as unknown, filters: [] as unknown[][] }
        const builder = {
          update: (values: unknown) => ((write.values = values), writes.push(write), builder),
          eq: (...args: unknown[]) => (write.filters.push(args), builder),
          then: (resolve: (value: { error: null }) => unknown) =>
            Promise.resolve({ error: null }).then(resolve),
        }
        return builder
      },
    },
  }
}

function stripeClient() {
  return {
    customers: { create: vi.fn(async () => ({ id: 'cus_new' })) },
    subscriptions: { list: vi.fn(async () => ({ data: [] as Array<{ status: string }> })) },
    checkout: {
      sessions: {
        create: vi.fn(async () => ({ url: 'https://checkout.stripe.test/c/pay_1' as string | null })),
      },
    },
  }
}

function post(body: unknown = { tier: 'pro' }) {
  return POST(
    new Request('https://shipsitself.test/api/stripe/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

const user = { id: USER_ID, email: 'founder@example.com' }
const freshOrg: OrgBilling = { id: ORG_ID, stripe_customer_id: null, stripe_subscription_id: null }

describe('POST /api/stripe/checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('STRIPE_PRO_PRICE_ID', 'price_pro')
    vi.stubEnv('STRIPE_AUTONOMOUS_PRICE_ID', 'price_autonomous')
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://shipsitself.test')
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('stores the new Stripe customer with the service-role client, scoped to the member\'s org', async () => {
    const session = sessionClient(user, freshOrg)
    const admin = adminClient()
    const stripe = stripeClient()
    createClient.mockResolvedValue(session.client)
    createAdminClient.mockReturnValue(admin.client)
    getStripe.mockReturnValue(stripe)

    const response = await post()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ url: 'https://checkout.stripe.test/c/pay_1' })
    // Signed-in users can no longer update billing columns (migration 00016),
    // so the session client is used for the membership check and nothing else.
    expect(session.tables).toEqual(['org_members'])
    expect(admin.writes).toEqual([
      {
        table: 'orgs',
        values: { stripe_customer_id: 'cus_new' },
        filters: [['id', ORG_ID]],
      },
    ])
    expect(stripe.customers.create).toHaveBeenCalledWith(
      { email: 'founder@example.com', metadata: { org_id: ORG_ID, user_id: USER_ID } },
      { idempotencyKey: `org-customer-${ORG_ID}` },
    )
    expect(stripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_new',
        line_items: [{ price: 'price_pro', quantity: 1 }],
        success_url: 'https://shipsitself.test/dashboard?billing=success',
      }),
    )
  })

  it('never reaches the service-role client or Stripe without a signed-in user', async () => {
    createClient.mockResolvedValue(sessionClient(null, null).client)

    const response = await post()

    expect(response.status).toBe(401)
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(getStripe).not.toHaveBeenCalled()
  })

  it('never reaches the service-role client or Stripe without an org membership', async () => {
    createClient.mockResolvedValue(sessionClient(user, null).client)

    const response = await post()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'No organization found' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(getStripe).not.toHaveBeenCalled()
  })

  it('refuses a second subscription that Stripe knows about before the webhook has linked it', async () => {
    const stripe = stripeClient()
    stripe.subscriptions.list.mockResolvedValue({ data: [{ status: 'trialing' }] })
    createClient.mockResolvedValue(
      sessionClient(user, { ...freshOrg, stripe_customer_id: 'cus_1' }).client,
    )
    getStripe.mockReturnValue(stripe)

    const response = await post()

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Use Manage Billing to change an existing subscription.',
    })
    expect(stripe.subscriptions.list).toHaveBeenCalledTimes(1)
    expect(stripe.subscriptions.list).toHaveBeenCalledWith({
      customer: 'cus_1',
      status: 'all',
      limit: 100,
    })
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled()
  })

  it('answers a 502 JSON body, without Stripe text, when Stripe fails', async () => {
    const stripe = stripeClient()
    stripe.checkout.sessions.create.mockRejectedValue(
      new Error('No such price: price_pro; request req_abc123'),
    )
    createClient.mockResolvedValue(sessionClient(user, freshOrg).client)
    createAdminClient.mockReturnValue(adminClient().client)
    getStripe.mockReturnValue(stripe)

    const response = await post()

    expect(response.status).toBe(502)
    const body = await response.json()
    expect(body).toEqual({ error: 'Unable to reach the billing provider. Please try again.' })
  })

  it('answers a JSON error rather than crashing when the Stripe client cannot be created', async () => {
    createClient.mockResolvedValue(sessionClient(user, freshOrg).client)
    getStripe.mockImplementation(() => {
      throw new Error('Neither apiKey nor config.authenticator provided')
    })

    const response = await post()

    expect(response.status).toBe(502)
    expect(await response.json()).toHaveProperty('error')
  })
})
