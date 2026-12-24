import type { TierName } from '@/lib/constants/tiers'
import type {
  SubscriptionSyncOptions,
  SubscriptionSyncResult,
} from '@/lib/stripe/sync-subscription'

/** Structural subset of a verified Stripe event. */
export type StripeWebhookEvent = {
  id: string
  type: string
  data: { object: unknown }
}

export type StripeWebhookDeps = {
  webhookSecret: string | undefined
  /** Verifies the signature over the raw body; throws when it does not match. */
  constructEvent(
    body: string,
    signature: string,
    secret: string,
  ): StripeWebhookEvent
  syncSubscription(
    subscriptionId: string,
    options: SubscriptionSyncOptions,
  ): Promise<SubscriptionSyncResult>
  notifyTierChanged(
    orgId: string,
    oldTier: TierName,
    newTier: TierName,
  ): Promise<void>
  logError?: (...args: unknown[]) => void
}

export type StripeWebhookResult = {
  status: number
  body: { received: true } | { error: string }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Which subscription an event is about, if it is one we act on. Nothing else
 * is read from the payload: it can be stale, so the handler re-fetches.
 */
function subscriptionIdForEvent(event: StripeWebhookEvent): string | null {
  const object = asRecord(event.data.object)
  if (!object) return null

  switch (event.type) {
    case 'checkout.session.completed': {
      if (object.mode !== 'subscription') return null
      return (
        nonEmptyString(object.subscription) ??
        nonEmptyString(asRecord(object.subscription)?.id)
      )
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      return nonEmptyString(object.id)
    default:
      return null
  }
}

export async function handleStripeWebhook(
  request: { body: string; signature: string | null },
  deps: StripeWebhookDeps,
): Promise<StripeWebhookResult> {
  const logError =
    deps.logError ?? ((...args: unknown[]) => console.error(...args))

  if (!request.signature) {
    return { status: 400, body: { error: 'Missing signature' } }
  }

  // Without the secret nothing can be verified. Say so loudly instead of
  // reporting every genuine Stripe delivery as an invalid signature.
  const secret = deps.webhookSecret
  if (!secret?.trim()) {
    logError(
      '[stripe/webhooks] STRIPE_WEBHOOK_SECRET is not configured; refusing to process events',
    )
    return { status: 500, body: { error: 'Webhook secret not configured' } }
  }

  let event: StripeWebhookEvent
  try {
    event = deps.constructEvent(request.body, request.signature, secret)
  } catch {
    return { status: 400, body: { error: 'Invalid signature' } }
  }

  try {
    const subscriptionId = subscriptionIdForEvent(event)
    if (subscriptionId) {
      const result = await deps.syncSubscription(subscriptionId, {
        // The signed event itself says the subscription is gone, so Stripe
        // no longer returning it confirms that rather than contradicting it.
        missingMeansCanceled: event.type === 'customer.subscription.deleted',
      })

      if (result.outcome !== 'ignored' && result.tierChanged) {
        try {
          await deps.notifyTierChanged(
            result.orgId,
            result.oldTier,
            result.newTier,
          )
        } catch (error) {
          // Billing state is already saved; failing here would only make
          // Stripe retry an event that no longer changes anything.
          logError(
            `[stripe/webhooks] tier change notification failed for event ${event.id} (${event.type})`,
            error,
          )
        }
      }
    }
  } catch (error) {
    logError(
      `[stripe/webhooks] handler failed for event ${event.id} (${event.type})`,
      error,
    )
    // 5xx makes Stripe retry; the handler is convergent, so retries are safe.
    return { status: 500, body: { error: 'Webhook handler failed' } }
  }

  return { status: 200, body: { received: true } }
}
