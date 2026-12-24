import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getStripe } from '@/lib/stripe/client'
import { TIERS, type TierName } from '@/lib/constants/tiers'
import {
  CheckoutConfigurationError,
  getCheckoutPriceId,
} from '@/lib/stripe/checkout-config'
import {
  createCheckoutDeps,
  startCheckout,
} from '@/lib/stripe/checkout-session'
import { getSiteUrl } from '@/lib/site-config'

export async function POST(request: Request) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await request.json().catch(() => null) as { tier?: TierName } | null
  const tier = body?.tier
  if (!tier || !TIERS[tier] || TIERS[tier].price === 0) {
    return NextResponse.json({ error: 'Invalid tier' }, { status: 400 })
  }

  let priceId: string
  try {
    priceId = getCheckoutPriceId(tier)
  } catch (error) {
    if (error instanceof CheckoutConfigurationError) {
      console.error('[stripe/checkout]', error.message)
      return NextResponse.json(
        { error: 'Billing is not configured yet. Please contact support.' },
        { status: 503 },
      )
    }
    throw error
  }

  // Get user's org
  const { data: membership } = await supabase
    .from('org_members')
    .select('org_id, orgs(id, stripe_customer_id, stripe_subscription_id)')
    .eq('user_id', user.id)
    .limit(1)
    .single()

  if (!membership?.orgs) {
    return NextResponse.json(
      { error: 'No organization found' },
      { status: 400 },
    )
  }

  const org = membership.orgs as unknown as {
    id: string
    stripe_customer_id: string | null
    stripe_subscription_id: string | null
  }

  // The session client above proved the caller belongs to this org. From here
  // on the org is addressed by that id only; the service-role client is needed
  // because signed-in users cannot write billing columns (migration 00016).
  const result = await startCheckout(
    {
      org,
      user: { id: user.id, email: user.email },
      tier,
      priceId,
      appUrl: getSiteUrl(),
    },
    createCheckoutDeps(getStripe, createAdminClient),
  )

  return NextResponse.json(result.body, { status: result.status })
}
