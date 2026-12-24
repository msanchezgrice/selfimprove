import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('dns/promises', () => ({ default: { lookup } }))

import {
  extractHostname,
  fetchPublicUrl,
  isAllowedOriginDomain,
  UnsafeUrlError,
  validatePublicUrl,
} from './validate-url'

describe('extractHostname', () => {
  it('parses full http(s) URLs and bare domains safely', () => {
    expect(extractHostname('https://ShipsItself.com/path')).toBe('shipsitself.com')
    expect(extractHostname('http://localhost:3000')).toBe('localhost')
    expect(extractHostname('myapp.com')).toBe('myapp.com')
  })

  it('returns null for empty, null-origin, or non-http schemes', () => {
    expect(extractHostname('')).toBeNull()
    expect(extractHostname(null)).toBeNull()
    expect(extractHostname('null')).toBeNull()
    expect(extractHostname('javascript:alert(1)')).toBeNull()
  })
})

describe('isAllowedOriginDomain', () => {
  it('allows requests when allowlist is empty or origin header is omitted', () => {
    expect(isAllowedOriginDomain('https://evil.com', [])).toBe(true)
    expect(isAllowedOriginDomain('', ['shipsitself.com'])).toBe(true)
  })

  it('rejects malformed or literal null origins when allowlist is present', () => {
    expect(isAllowedOriginDomain('null', ['shipsitself.com'])).toBe(false)
    expect(isAllowedOriginDomain('not-a-url', ['shipsitself.com'])).toBe(false)
  })

  it('supports exact and wildcard subdomain matching', () => {
    expect(isAllowedOriginDomain('https://shipsitself.com', ['shipsitself.com'])).toBe(true)
    expect(isAllowedOriginDomain('https://app.shipsitself.com', ['*.shipsitself.com'])).toBe(true)
    expect(isAllowedOriginDomain('https://shipsitself.com', ['*.shipsitself.com'])).toBe(true)
    expect(isAllowedOriginDomain('https://evil.com', ['*.shipsitself.com'])).toBe(false)
  })
})

describe('fetchPublicUrl', () => {
  const fetchMock = vi.fn()
  const DNS: Record<string, string> = {
    'public.example': '93.184.216.34',
    'cdn.example': '151.101.1.69',
    'rebind.example': '10.0.0.5',
    '169.254.169.254': '169.254.169.254',
    '127.0.0.1': '127.0.0.1',
  }

  function redirect(location: string, status = 302) {
    return new Response(null, { status, headers: { location } })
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
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns status, headers and body for a public URL without auto-following redirects', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>hi</html>', { status: 200, headers: { 'x-test': '1' } }),
    )

    const res = await fetchPublicUrl('https://public.example/', {
      headers: { 'User-Agent': 'Ships-Itself-Bot/1.0' },
    })

    expect(res).toMatchObject({
      ok: true,
      status: 200,
      text: '<html>hi</html>',
      truncated: false,
      url: 'https://public.example/',
    })
    expect(res.headers.get('x-test')).toBe('1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://public.example/')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toEqual({ 'User-Agent': 'Ships-Itself-Bot/1.0' })
  })

  it('follows redirects between public hosts, resolving relative locations', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://cdn.example/a'))
      .mockResolvedValueOnce(redirect('/b', 307))
      .mockResolvedValueOnce(new Response('done', { status: 200 }))

    const res = await fetchPublicUrl('https://public.example/start')

    expect(res.text).toBe('done')
    expect(res.url).toBe('https://cdn.example/b')
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://public.example/start',
      'https://cdn.example/a',
      'https://cdn.example/b',
    ])
  })

  it('refuses a public URL that redirects to the cloud metadata address', async () => {
    fetchMock.mockResolvedValueOnce(redirect('http://169.254.169.254/latest/meta-data/'))

    await expect(fetchPublicUrl('https://public.example/')).rejects.toBeInstanceOf(UnsafeUrlError)
    // The internal address must never be requested.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses a redirect to a hostname that resolves to a private address', async () => {
    fetchMock.mockResolvedValueOnce(redirect('https://rebind.example/admin'))

    await expect(fetchPublicUrl('https://public.example/')).rejects.toBeInstanceOf(UnsafeUrlError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses a redirect to loopback on a later hop', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('https://cdn.example/a'))
      .mockResolvedValueOnce(redirect('http://127.0.0.1:5432/'))

    await expect(fetchPublicUrl('https://public.example/')).rejects.toBeInstanceOf(UnsafeUrlError)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each(['file:///etc/passwd', 'ftp://public.example/x', 'gopher://public.example/'])(
    'refuses a redirect to non-http(s) scheme %s',
    async (location) => {
      fetchMock.mockResolvedValueOnce(redirect(location))

      await expect(fetchPublicUrl('https://public.example/')).rejects.toBeInstanceOf(UnsafeUrlError)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  it('refuses a private or non-http initial URL without making a request', async () => {
    await expect(fetchPublicUrl('http://127.0.0.1/')).rejects.toBeInstanceOf(UnsafeUrlError)
    await expect(fetchPublicUrl('file:///etc/passwd')).rejects.toBeInstanceOf(UnsafeUrlError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('gives up after the redirect cap', async () => {
    fetchMock.mockImplementation(async () => redirect('https://public.example/loop'))

    await expect(
      fetchPublicUrl('https://public.example/', { maxRedirects: 5 }),
    ).rejects.toThrow(/too many redirects/i)
    // Initial request + 5 followed redirects, then stop.
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it('caps the response body and reports truncation', async () => {
    fetchMock.mockResolvedValueOnce(new Response('x'.repeat(5000), { status: 200 }))

    const res = await fetchPublicUrl('https://public.example/', { maxBytes: 1000 })

    expect(res.text.length).toBe(1000)
    expect(res.truncated).toBe(true)
  })

  it('does not read the body when maxBytes is 0', async () => {
    const body = new Response('should not be read', { status: 200 })
    fetchMock.mockResolvedValueOnce(body)

    const res = await fetchPublicUrl('https://public.example/robots.txt', { maxBytes: 0 })

    expect(res.ok).toBe(true)
    expect(res.text).toBe('')
  })

  it('aborts when the overall timeout elapses', async () => {
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason))
        }),
    )

    await expect(
      fetchPublicUrl('https://public.example/', { timeoutMs: 20 }),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})

describe('validatePublicUrl (unchanged behaviour)', () => {
  beforeEach(() => {
    lookup.mockReset()
  })

  it('accepts a public host and rejects private, metadata and non-http targets', async () => {
    lookup.mockResolvedValue({ address: '93.184.216.34', family: 4 })
    expect(await validatePublicUrl('https://public.example/')).toEqual({ valid: true })

    lookup.mockResolvedValue({ address: '192.168.1.10', family: 4 })
    expect(await validatePublicUrl('https://intranet.example/')).toEqual({
      valid: false,
      error: 'URL resolves to private IP',
    })

    expect(await validatePublicUrl('http://metadata.google.internal/')).toEqual({
      valid: false,
      error: 'Blocked host',
    })
    expect(await validatePublicUrl('ftp://public.example/')).toEqual({
      valid: false,
      error: 'Only HTTP(S) URLs allowed',
    })
    expect(await validatePublicUrl('not a url')).toEqual({ valid: false, error: 'Invalid URL' })
  })
})
