import { describe, expect, it } from 'vitest'

import { openBillingPortal } from './portal-session'

const input = {
  customerId: 'cus_1',
  returnUrl: 'https://shipsitself.test/dashboard',
}

function setup(createPortalSession: (params: unknown) => Promise<{ url: string | null }>) {
  const errors: unknown[][] = []
  const requests: unknown[] = []
  return {
    errors,
    requests,
    deps: {
      createPortalSession: async (params: unknown) => {
        requests.push(params)
        return createPortalSession(params)
      },
      logError: (...args: unknown[]) => errors.push(args),
    },
  }
}

describe('openBillingPortal', () => {
  it('returns the portal URL for the org customer', async () => {
    const { deps, requests } = setup(async () => ({ url: 'https://billing.stripe.test/p/1' }))

    const result = await openBillingPortal(input, deps)

    expect(requests).toEqual([
      { customer: 'cus_1', return_url: 'https://shipsitself.test/dashboard' },
    ])
    expect(result).toEqual({
      status: 200,
      body: { url: 'https://billing.stripe.test/p/1' },
    })
  })

  it('answers a 502 JSON error without Stripe text when Stripe fails', async () => {
    const stripeError = new Error('No such customer: cus_1; request req_abc123')
    const { deps, errors } = setup(async () => {
      throw stripeError
    })

    const result = await openBillingPortal(input, deps)

    expect(result).toEqual({
      status: 502,
      body: { error: 'Unable to reach the billing provider. Please try again.' },
    })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain(stripeError)
  })

  it('answers 502 when Stripe returns a session without a URL', async () => {
    const { deps, errors } = setup(async () => ({ url: null }))

    const result = await openBillingPortal(input, deps)

    expect(result.status).toBe(502)
    expect(result.body).toHaveProperty('error')
    expect(errors).toHaveLength(1)
  })
})
