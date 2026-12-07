'use client'

import Link from 'next/link'
import type { ComponentProps } from 'react'
import { trackEvent } from '@/lib/analytics'

type TrackedLinkProps = ComponentProps<typeof Link> & {
  eventName: string
  eventProps?: Record<string, string | number | boolean>
}

/**
 * Client link wrapper that fires a GA4 + PostHog analytics event on click.
 */
export function TrackedLink({
  eventName,
  eventProps,
  onClick,
  ...props
}: TrackedLinkProps) {
  return (
    <Link
      {...props}
      onClick={(e) => {
        trackEvent(eventName, eventProps)
        onClick?.(e)
      }}
    />
  )
}
