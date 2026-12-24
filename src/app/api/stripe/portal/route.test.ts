import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { createClient, getStripe } = vi.hoisted(() => ({
  createClient: vi.fn(),
  getStripe: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/stripe/client', () => ({ getStripe }))

import { POST } from './route'

function sessionClient(
  user: { id: string } | null,
  org: { stripe_customer_id: string | null } | null,
) {
  const membership = {
    select: () => membership,
    eq: () => membership,
    limit: () => membership,
    single: async () => ({ data: org ? { orgs: org } : null, error: null }),
  }
  return {
    auth: { getUser: async () => ({ data: { user } }) },
    from: () => membership,
  }
}

function stripeClient(create: () => Promise<{ url: string | null }>) {
  return { billingPortal: { sessions: { create: vi.fn(create) } } }
}

describe('POST /api/stripe/portal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://shipsitself.test')
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('opens the portal for the org customer', async () => {
    const stripe = stripeClient(async () => ({ url: 'https://billing.stripe.test/p/1' }))
    createClient.mockResolvedValue(sessionClient({ id: 'user-1' }, { stripe_customer_id: 'cus_1' }))
    getStripe.mockReturnValue(stripe)

    const response = await POST()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ url: 'https://billing.stripe.test/p/1' })
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
      customer: 'cus_1',
      return_url: 'https://shipsitself.test/dashboard',
    })
  })

  it('keeps the existing 401 and "No billing account" answers', async () => {
    createClient.mockResolvedValue(sessionClient(null, null))
    expect((await POST()).status).toBe(401)

    createClient.mockResolvedValue(sessionClient({ id: 'user-1' }, { stripe_customer_id: null }))
    const response = await POST()
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'No billing account' })
    expect(getStripe).not.toHaveBeenCalled()
  })

  it('answers a 502 JSON body, without Stripe text, when Stripe fails', async () => {
    createClient.mockResolvedValue(sessionClient({ id: 'user-1' }, { stripe_customer_id: 'cus_1' }))
    getStripe.mockReturnValue(
      stripeClient(async () => {
        throw new Error('No such customer: cus_1; request req_abc123')
      }),
    )

    const response = await POST()

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: 'Unable to reach the billing provider. Please try again.',
    })
  })

  it('answers 502 when Stripe returns no portal URL', async () => {
    createClient.mockResolvedValue(sessionClient({ id: 'user-1' }, { stripe_customer_id: 'cus_1' }))
    getStripe.mockReturnValue(stripeClient(async () => ({ url: null })))

    const response = await POST()

    expect(response.status).toBe(502)
    expect(await response.json()).toHaveProperty('error')
  })
})
