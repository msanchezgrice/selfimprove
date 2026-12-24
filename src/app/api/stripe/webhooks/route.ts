import { NextResponse } from 'next/server'
import { getStripe } from '@/lib/stripe/client'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifyTierChanged } from '@/lib/notifications'
import { syncSubscription } from '@/lib/stripe/sync-subscription'
import { createSubscriptionSyncDeps } from '@/lib/stripe/sync-subscription-deps'
import { handleStripeWebhook } from '@/lib/stripe/webhook'

export async function POST(request: Request) {
  // Signature verification needs the exact bytes Stripe sent: read the raw
  // body as text and never re-serialise it.
  const body = await request.text()
  const signature = request.headers.get('stripe-signature')

  let stripe: ReturnType<typeof getStripe>
  try {
    stripe = getStripe()
  } catch (error) {
    // e.g. STRIPE_SECRET_KEY unset. Must not be reported as a bad signature.
    console.error('[stripe/webhooks] Stripe client is not configured', error)
    return NextResponse.json(
      { error: 'Stripe is not configured' },
      { status: 500 },
    )
  }

  const result = await handleStripeWebhook(
    { body, signature },
    {
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
      constructEvent: (rawBody, sig, secret) =>
        stripe.webhooks.constructEvent(rawBody, sig, secret),
      // Service-role client: tier and the Stripe id columns are not writable
      // by signed-in users.
      syncSubscription: (subscriptionId, options) =>
        syncSubscription(
          subscriptionId,
          createSubscriptionSyncDeps(stripe, createAdminClient()),
          options,
        ),
      notifyTierChanged: async (orgId, oldTier, newTier) => {
        const { data: orgProject } = await createAdminClient()
          .from('projects')
          .select('id')
          .eq('org_id', orgId)
          .limit(1)
          .maybeSingle()
        if (orgProject) {
          await notifyTierChanged(orgProject.id, oldTier, newTier)
        }
      },
    },
  )

  return NextResponse.json(result.body, { status: result.status })
}
