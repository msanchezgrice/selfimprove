// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { captureMock } = vi.hoisted(() => ({
  captureMock: vi.fn(),
}))

vi.mock('posthog-js', () => ({
  default: {
    __loaded: true,
    capture: captureMock,
  },
}))

import { trackEvent } from './analytics'

describe('trackEvent', () => {
  const gtagMock = vi.fn()

  beforeEach(() => {
    window.gtag = gtagMock
  })

  afterEach(() => {
    captureMock.mockClear()
    gtagMock.mockClear()
    delete window.gtag
  })

  it('dispatches events to both GA4 gtag and PostHog', () => {
    trackEvent('cta_clicked', { location: 'hero', tier: 'pro' })

    expect(gtagMock).toHaveBeenCalledWith('event', 'cta_clicked', {
      location: 'hero',
      tier: 'pro',
    })
    expect(captureMock).toHaveBeenCalledWith('cta_clicked', {
      location: 'hero',
      tier: 'pro',
    })
  })
})
