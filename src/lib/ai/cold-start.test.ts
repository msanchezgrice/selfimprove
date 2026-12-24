import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('dns/promises', () => ({ default: { lookup } }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))

import { analyzeSite } from './cold-start'

const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  lookup.mockReset()
  lookup.mockImplementation(async (host: string) => {
    if (host === 'public.example') return { address: '93.184.216.34', family: 4 }
    if (host === '169.254.169.254') return { address: '169.254.169.254', family: 4 }
    throw new Error(`ENOTFOUND ${host}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('analyzeSite outbound fetches', () => {
  it('does not follow a homepage redirect to an internal address', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    )

    const analysis = await analyzeSite('https://public.example/')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual')
    expect(analysis.title).toBe('')
    expect(analysis.hasSitemap).toBe(false)
  })

  it('analyses the page and probes side files without following redirects blindly', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === 'https://public.example/') {
        return new Response('<html lang="en"><head><title> Demo </title></head><body></body></html>', {
          status: 200,
          headers: { 'strict-transport-security': 'max-age=1' },
        })
      }
      if (url === 'https://public.example/sitemap.xml') return new Response('<xml/>', { status: 200 })
      if (url === 'https://public.example/robots.txt') {
        // A probe that tries to bounce to the metadata service must count as "not found".
        return new Response(null, {
          status: 301,
          headers: { location: 'http://169.254.169.254/' },
        })
      }
      return new Response('nope', { status: 404 })
    })

    const analysis = await analyzeSite('https://public.example/')

    expect(analysis.title).toBe('Demo')
    expect(analysis.hasSitemap).toBe(true)
    expect(analysis.hasRobotsTxt).toBe(false)
    expect(analysis.securityHints).not.toContain('Missing Strict-Transport-Security header')
    const requested = fetchMock.mock.calls.map((c) => c[0])
    expect(requested).not.toContain('http://169.254.169.254/')
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.redirect).toBe('manual')
    }
  })
})
