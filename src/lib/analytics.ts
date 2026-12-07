import posthog from 'posthog-js'

type AnalyticsValue = string | number | boolean

declare global {
  interface Window {
    gtag?: (
      command: 'event',
      eventName: string,
      parameters?: Record<string, AnalyticsValue>,
    ) => void
  }
}

export function trackEvent(
  eventName: string,
  parameters?: Record<string, AnalyticsValue>,
) {
  if (typeof window === 'undefined') return
  window.gtag?.('event', eventName, parameters)

  try {
    if (
      process.env.NEXT_PUBLIC_POSTHOG_KEY ||
      (posthog as unknown as { __loaded?: boolean }).__loaded
    ) {
      posthog.capture(eventName, parameters)
    }
  } catch {
    // Non-fatal: analytics should never break product UI flows
  }
}
