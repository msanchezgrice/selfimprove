import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('dns/promises', () => ({ default: { lookup } }))

import {
  createHogQLAlert,
  getInsightSnapshot,
  listInsights,
  runHogQL,
  type PostHogConfig,
} from './client'

const fetchMock = vi.fn()
const DNS: Record<string, string> = {
  'us.posthog.com': '104.18.0.1',
  'posthog.selfhosted.example': '203.0.113.9',
  'internal.example': '10.0.0.7',
  '169.254.169.254': '169.254.169.254',
}

const good: PostHogConfig = { host: 'https://us.posthog.com', apiKey: 'phx_secret', projectId: '12345' }
const UPSTREAM_BODY = 'internal-service-banner root:x:0:0 secret-token-abc'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  lookup.mockReset()
  lookup.mockImplementation(async (host: string) => {
    const address = DNS[host]
    if (!address) throw new Error(`ENOTFOUND ${host}`)
    return { address, family: 4 }
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('PostHog client request hardening', () => {
  it('queries the validated host with redirects disabled', async () => {
    fetchMock.mockResolvedValueOnce(json({ columns: ['a'], results: [[1]] }))

    const out = await runHogQL(good, 'select 1')

    expect(out).toEqual({ columns: ['a'], rows: [[1]] })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://us.posthog.com/api/projects/12345/query/')
    expect(init.redirect).toBe('error')
    expect(init.headers.Authorization).toBe('Bearer phx_secret')
  })

  it('accepts a public self-hosted https host with a trailing slash', async () => {
    fetchMock.mockResolvedValueOnce(json({ results: [] }))

    await listInsights({ ...good, host: 'https://posthog.selfhosted.example/' })

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://posthog.selfhosted.example/api/projects/12345/insights/?limit=50&saved=true',
    )
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error')
  })

  it.each([
    ['plain http', 'http://us.posthog.com'],
    ['a host resolving to a private address', 'https://internal.example'],
    ['the metadata address', 'https://169.254.169.254'],
    ['an unresolvable host', 'https://nope.invalid'],
    ['embedded credentials', 'https://user:pass@us.posthog.com'],
    ['a non-URL', 'us.posthog.com'],
    ['a non-http scheme', 'file:///etc/passwd'],
  ])('refuses %s as the host without sending the API key anywhere', async (_label, host) => {
    await expect(runHogQL({ ...good, host }, 'select 1')).rejects.toThrow(/PostHog host/)
    await expect(listInsights({ ...good, host })).rejects.toThrow(/PostHog host/)
    await expect(
      createHogQLAlert(
        { ...good, host },
        { name: 'n', eventName: 'e', webhookUrl: 'https://x.example/hook', subscribedUserIds: [1] },
      ),
    ).rejects.toThrow(/PostHog host/)
    await expect(getInsightSnapshot({ ...good, host }, 'abc123')).rejects.toThrow(/PostHog host/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['abc', '12/../../users', '12?x=1', '12#frag', '', ' 12', '@current', '1e3'])(
    'refuses non-numeric project id %j',
    async (projectId) => {
      await expect(runHogQL({ ...good, projectId }, 'select 1')).rejects.toThrow(
        /PostHog project id/,
      )
      await expect(listInsights({ ...good, projectId })).rejects.toThrow(/PostHog project id/)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('validates the host before resolving alert subscribers via /api/users/@me/', async () => {
    await expect(
      createHogQLAlert(
        { ...good, host: 'https://internal.example' },
        { name: 'n', eventName: 'e', webhookUrl: 'https://x.example/hook' },
      ),
    ).rejects.toThrow(/PostHog host/)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('PostHog client error messages', () => {
  it('reports only the status code when a HogQL query fails', async () => {
    fetchMock.mockResolvedValueOnce(new Response(UPSTREAM_BODY, { status: 500 }))

    const err = await runHogQL(good, 'select 1').catch((e: Error) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('500')
    expect((err as Error).message).not.toContain('secret-token-abc')
    expect((err as Error).message).not.toContain('root:x')
  })

  it('reports only the status code when listing insights fails', async () => {
    fetchMock.mockResolvedValueOnce(new Response(UPSTREAM_BODY, { status: 403 }))

    const err = await listInsights(good).catch((e: Error) => e)

    expect((err as Error).message).toContain('403')
    expect((err as Error).message).not.toContain('secret-token-abc')
  })

  it('reports only the status code when creating the alert insight or alert fails', async () => {
    const args = {
      name: 'n',
      eventName: 'e',
      webhookUrl: 'https://x.example/hook',
      subscribedUserIds: [1],
    }

    fetchMock.mockResolvedValueOnce(new Response(UPSTREAM_BODY, { status: 400 }))
    const insightErr = await createHogQLAlert(good, args).catch((e: Error) => e)
    expect((insightErr as Error).message).toContain('400')
    expect((insightErr as Error).message).not.toContain('secret-token-abc')

    fetchMock
      .mockResolvedValueOnce(json({ id: 77 }))
      .mockResolvedValueOnce(new Response(UPSTREAM_BODY, { status: 422 }))
    const alertErr = await createHogQLAlert(good, args).catch((e: Error) => e)
    expect((alertErr as Error).message).toContain('422')
    expect((alertErr as Error).message).not.toContain('secret-token-abc')
  })

  it('never sends a request with redirects enabled', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ id: 9 })) // /api/users/@me/
      .mockResolvedValueOnce(json({ id: 77 })) // insight
      .mockResolvedValueOnce(json({ id: 'alert_1' })) // alert
      .mockResolvedValueOnce(json({ name: 'i', result: [] })) // snapshot

    await createHogQLAlert(good, { name: 'n', eventName: 'e', webhookUrl: 'https://x.example/h' })
    await getInsightSnapshot(good, 'abc123')

    expect(fetchMock).toHaveBeenCalledTimes(4)
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.redirect).toBe('error')
    }
  })
})
