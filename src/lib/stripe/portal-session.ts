export type PortalDeps = {
  createPortalSession(params: {
    customer: string
    return_url: string
  }): Promise<{ url: string | null }>
  logError?: (...args: unknown[]) => void
}

export type PortalResult = {
  status: number
  body: { url: string } | { error: string }
}

// Stripe's own error text stays in the server log, never in the response.
const PROVIDER_ERROR: PortalResult = {
  status: 502,
  body: { error: 'Unable to reach the billing provider. Please try again.' },
}

export async function openBillingPortal(
  input: { customerId: string; returnUrl: string },
  deps: PortalDeps,
): Promise<PortalResult> {
  const logError =
    deps.logError ?? ((...args: unknown[]) => console.error(...args))

  try {
    const session = await deps.createPortalSession({
      customer: input.customerId,
      return_url: input.returnUrl,
    })

    if (!session.url) {
      logError('[stripe/portal] Stripe returned a portal session without a URL')
      return PROVIDER_ERROR
    }

    return { status: 200, body: { url: session.url } }
  } catch (error) {
    logError('[stripe/portal] Stripe request failed', error)
    return PROVIDER_ERROR
  }
}
