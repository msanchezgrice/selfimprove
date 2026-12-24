import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getStripe, createAdminClient, notifyTierChanged } = vi.hoisted(() => ({
  getStripe: vi.fn(),
  createAdminClient: vi.fn(),
  notifyTierChanged: vi.fn(),
}))

vi.mock('@/lib/stripe/client', () => ({ getStripe }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/notifications', () => ({ notifyTierChanged }))

import { POST } from './route'

const ORG_ID = '0b4f6a52-6c1d-4d5e-9a6b-1f2e3d4c5b6a'
const RAW_BODY = '{"id":"evt_1",  "untouched": "raw body"}'

type OrgRow = {
  id: string
  tier: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
}

/** Just enough of PostgREST to run the real sync against in-memory rows. */
function fakeAdminClient(orgs: OrgRow[], projects: Array<{ id: string; org_id: string }>) {
  return {
    from(table: string) {
      const rows: Array<Record<string, unknown>> = table === 'orgs' ? orgs : projects
      const filters: Array<(row: Record<string, unknown>) => boolean> = []
      let patch: Record<string, unknown> | null = null
      const matching = () => rows.filter((row) => filters.every((f) => f(row)))
      const run = () => {
        const hit = matching()
        if (patch) hit.forEach((row) => Object.assign(row, patch))
        return hit
      }
      const builder = {
        select: () => builder,
        limit: () => builder,
        update: (values: Record<string, unknown>) => ((patch = values), builder),
        eq: (column: string, value: unknown) => (
          filters.push((row) => row[column] === value), builder
        ),
        is: (column: string, value: unknown) => (
          filters.push((row) => row[column] === value), builder
        ),
        maybeSingle: async () => {
          const [row] = run()
          // Copy, as a real client would: callers never hold the stored row.
          return { data: row ? { ...row } : null, error: null }
        },
        then: (
          resolve: (value: { data: unknown[]; error: null }) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve({ data: run(), error: null }).then(resolve, reject),
      }
      return builder
    },
  }
}

function fakeStripe(event: unknown, subscriptions: Record<string, unknown>) {
  const constructEvent = vi.fn(() => event)
  const retrieve = vi.fn(async (id: string) => {
    const subscription = subscriptions[id]
    if (!subscription) {
      throw Object.assign(new Error(`No such subscription: ${id}`), {
        code: 'resource_missing',
      })
    }
    return subscription
  })
  return {
    stripe: { webhooks: { constructEvent }, subscriptions: { retrieve } },
    constructEvent,
    retrieve,
  }
}

function post(signature: string | null = 't=1,v1=abc') {
  const headers = new Headers()
  if (signature !== null) headers.set('stripe-signature', signature)
  return POST(
    new Request('https://shipsitself.test/api/stripe/webhooks', {
      method: 'POST',
      headers,
      body: RAW_BODY,
    }),
  )
}

const liveSubscription = {
  id: 'sub_A',
  status: 'active',
  customer: 'cus_1',
  // Stale: the customer upgraded in the Billing Portal.
  metadata: { org_id: ORG_ID, tier: 'pro' },
  items: { data: [{ price: { id: 'price_autonomous' } }] },
}

describe('POST /api/stripe/webhooks', () => {
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_test')
    vi.stubEnv('STRIPE_PRO_PRICE_ID', 'price_pro')
    vi.stubEnv('STRIPE_AUTONOMOUS_PRICE_ID', 'price_autonomous')
    notifyTierChanged.mockResolvedValue(undefined)
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('converges the org to the live subscription and announces the change once', async () => {
    const orgs: OrgRow[] = [
      { id: ORG_ID, tier: 'pro', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_A' },
    ]
    const { stripe, constructEvent, retrieve } = fakeStripe(
      {
        id: 'evt_1',
        type: 'customer.subscription.updated',
        // Deliberately stale payload: only the id may be used.
        data: { object: { id: 'sub_A', status: 'canceled', metadata: { tier: 'pro' } } },
      },
      { sub_A: liveSubscription },
    )
    getStripe.mockReturnValue(stripe)
    createAdminClient.mockReturnValue(
      fakeAdminClient(orgs, [{ id: 'project-1', org_id: ORG_ID }]),
    )

    const first = await post()
    const replay = await post()

    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ received: true })
    expect(replay.status).toBe(200)
    expect(constructEvent).toHaveBeenCalledWith(RAW_BODY, 't=1,v1=abc', 'whsec_test')
    expect(retrieve).toHaveBeenCalledWith('sub_A')
    expect(orgs[0]).toMatchObject({ tier: 'autonomous', stripe_subscription_id: 'sub_A' })
    expect(notifyTierChanged).toHaveBeenCalledTimes(1)
    expect(notifyTierChanged).toHaveBeenCalledWith('project-1', 'pro', 'autonomous')
  })

  it('answers 500, not 400, when the webhook secret is not configured', async () => {
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', '')
    const { stripe, constructEvent } = fakeStripe({}, {})
    getStripe.mockReturnValue(stripe)

    const response = await post()

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Webhook secret not configured' })
    expect(constructEvent).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalled()
  })

  it('answers 500, not "invalid signature", when the Stripe client cannot be created', async () => {
    getStripe.mockImplementation(() => {
      throw new Error('Neither apiKey nor config.authenticator provided')
    })

    const response = await post()

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Stripe is not configured' })
    expect(consoleError).toHaveBeenCalled()
  })

  it('answers 400 for a bad signature without touching the database', async () => {
    const { stripe, constructEvent } = fakeStripe({}, {})
    constructEvent.mockImplementation(() => {
      throw new Error('No signatures found matching the expected signature for payload')
    })
    getStripe.mockReturnValue(stripe)

    const response = await post()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid signature' })
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('answers 500 JSON without leaking details when the handler fails', async () => {
    const { stripe } = fakeStripe(
      { id: 'evt_9', type: 'customer.subscription.updated', data: { object: { id: 'sub_A' } } },
      { sub_A: liveSubscription },
    )
    getStripe.mockReturnValue(stripe)
    createAdminClient.mockImplementation(() => {
      throw new Error('supabaseKey is required: service-role-secret')
    })

    const response = await post()

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Webhook handler failed' })
    expect(String(consoleError.mock.calls[0]?.[0])).toContain('evt_9')
  })
})
