import type { SupabaseClient } from '@supabase/supabase-js'

import type { TierName } from '@/lib/constants/tiers'
import { getSubscriptionData } from '@/lib/stripe/checkout-config'
import { isTerminalSubscriptionStatus } from '@/lib/stripe/subscription-state'

export type CheckoutOrg = {
  id: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
}

type CustomerRequest = {
  email: string | undefined
  metadata: { org_id: string; user_id: string }
}

type CheckoutSessionRequest = {
  customer: string
  mode: 'subscription'
  line_items: Array<{ price: string; quantity: number }>
  metadata: { org_id: string; tier: string }
  subscription_data: {
    trial_period_days?: number
    metadata: { org_id: string; tier: string }
  }
  allow_promotion_codes: boolean
  success_url: string
  cancel_url: string
}

export type CheckoutDeps = {
  createCustomer(
    params: CustomerRequest,
    options: { idempotencyKey: string },
  ): Promise<{ id: string }>
  /** Resolves false (rather than throwing) when the id could not be stored. */
  saveCustomerId(orgId: string, customerId: string): Promise<boolean>
  /** Every subscription the customer has ever had, in any status. */
  listSubscriptions(
    customerId: string,
  ): Promise<{ data: Array<{ status: string }> }>
  createSession(params: CheckoutSessionRequest): Promise<{ url: string | null }>
  logError?: (...args: unknown[]) => void
}

export type CheckoutResult = {
  status: number
  body: { url: string } | { error: string }
}

const EXISTING_SUBSCRIPTION: CheckoutResult = {
  status: 409,
  body: { error: 'Use Manage Billing to change an existing subscription.' },
}

// Never echo Stripe's own error text to the browser: it can carry request ids,
// key fragments and account details. The detail goes to the server log.
const PROVIDER_ERROR: CheckoutResult = {
  status: 502,
  body: { error: 'Unable to reach the billing provider. Please try again.' },
}

export async function startCheckout(
  input: {
    org: CheckoutOrg
    user: { id: string; email?: string }
    tier: TierName
    priceId: string
    appUrl: string
  },
  deps: CheckoutDeps,
): Promise<CheckoutResult> {
  const { org, user, tier, priceId, appUrl } = input
  const logError =
    deps.logError ?? ((...args: unknown[]) => console.error(...args))

  if (org.stripe_subscription_id) {
    return EXISTING_SUBSCRIPTION
  }

  try {
    let customerId = org.stripe_customer_id
    let hasSubscriptionHistory = false

    if (customerId) {
      // The org row only learns about a subscription once the webhook lands.
      // Ask Stripe directly so a delayed webhook cannot let the customer buy
      // a second subscription alongside one that is still alive.
      const subscriptions = await deps.listSubscriptions(customerId)
      if (
        subscriptions.data.some(
          (subscription) => !isTerminalSubscriptionStatus(subscription.status),
        )
      ) {
        return EXISTING_SUBSCRIPTION
      }
      hasSubscriptionHistory = subscriptions.data.length > 0
    } else {
      const customer = await deps.createCustomer(
        {
          email: user.email,
          metadata: { org_id: org.id, user_id: user.id },
        },
        // A double-click (or a retry after a failed save) gets the same
        // Stripe customer back instead of creating a duplicate.
        { idempotencyKey: `org-customer-${org.id}` },
      )
      customerId = customer.id

      let saved = false
      try {
        saved = await deps.saveCustomerId(org.id, customerId)
      } catch (error) {
        logError('[stripe/checkout] saving the billing customer failed', error)
      }
      if (!saved) {
        return {
          status: 500,
          body: { error: 'Unable to save billing customer' },
        }
      }
    }

    const session = await deps.createSession({
      customer: customerId,
      mode: 'subscription',
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      metadata: { org_id: org.id, tier },
      subscription_data: {
        ...getSubscriptionData(hasSubscriptionHistory),
        metadata: { org_id: org.id, tier },
      },
      allow_promotion_codes: true,
      success_url: `${appUrl}/dashboard?billing=success`,
      cancel_url: `${appUrl}/dashboard?billing=cancelled`,
    })

    if (!session.url) {
      logError('[stripe/checkout] Stripe returned a checkout session without a URL')
      return PROVIDER_ERROR
    }

    return { status: 200, body: { url: session.url } }
  } catch (error) {
    logError('[stripe/checkout] Stripe request failed', error)
    return PROVIDER_ERROR
  }
}

type CheckoutStripeClient = {
  customers: {
    create(
      params: CustomerRequest,
      options: { idempotencyKey: string },
    ): Promise<{ id: string }>
  }
  subscriptions: {
    list(params: {
      customer: string
      status: 'all'
      limit: number
    }): Promise<{ data: Array<{ status: string }> }>
  }
  checkout: {
    sessions: {
      create(params: CheckoutSessionRequest): Promise<{ url: string | null }>
    }
  }
}

/**
 * Production wiring for `startCheckout`. Both clients are resolved lazily so a
 * missing key surfaces as a handled JSON error, and so the service-role client
 * is only created when there is a customer id to store.
 *
 * `getAdminClient` must return the service-role client: `stripe_customer_id`
 * is not writable by signed-in users (see migration 00016). Only call this
 * after the caller's membership of the org has been verified.
 */
export function createCheckoutDeps(
  getStripeClient: () => CheckoutStripeClient,
  getAdminClient: () => SupabaseClient,
): CheckoutDeps {
  return {
    createCustomer: (params, options) =>
      getStripeClient().customers.create(params, options),

    async saveCustomerId(orgId, customerId) {
      const { error } = await getAdminClient()
        .from('orgs')
        .update({ stripe_customer_id: customerId })
        .eq('id', orgId)
      if (error) {
        console.error(
          '[stripe/checkout] saving the billing customer failed:',
          error.message,
        )
        return false
      }
      return true
    },

    // One call serves both the double-subscription guard and trial
    // eligibility. 100 is Stripe's page maximum.
    listSubscriptions: (customerId) =>
      getStripeClient().subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
      }),

    createSession: (params) =>
      getStripeClient().checkout.sessions.create(params),
  }
}
