import { URL } from 'url'
import dns from 'dns/promises'

/**
 * Safely extracts the lowercase hostname from a URL string (or bare domain).
 * Returns null if the input cannot be parsed as a valid HTTP(S) host.
 */
export function extractHostname(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed || trimmed === 'null') return null
  const candidate = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
      return null
    }
    return parsed.hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Validates a request Origin header against a project's domain allowlist.
 * Supports exact host matches and `*.example.com` wildcard subdomains.
 * Empty allowlist or missing origin is permitted for non-browser / legacy callers.
 */
export function isAllowedOriginDomain(
  origin: string | null | undefined,
  allowedDomains: string[] | null | undefined,
): boolean {
  const list = allowedDomains ?? []
  if (list.length === 0 || !origin) return true

  let originHost: string
  try {
    originHost = new URL(origin).hostname.toLowerCase()
    if (!originHost) return false
  } catch {
    return false
  }

  return list.some((rawDomain) => {
    const domain = rawDomain.trim().toLowerCase()
    if (!domain) return false
    if (domain.startsWith('*.')) {
      return originHost.endsWith(domain.slice(1)) || originHost === domain.slice(2)
    }
    return originHost === domain
  })
}

/**
 * Validates that a URL points to a public internet host.
 * Blocks RFC1918, link-local, loopback, and metadata endpoints.
 */
export async function validatePublicUrl(urlString: string): Promise<{ valid: boolean; error?: string }> {
  let parsed: URL
  try {
    parsed = new URL(urlString)
  } catch {
    return { valid: false, error: 'Invalid URL' }
  }

  // Only allow http/https
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { valid: false, error: 'Only HTTP(S) URLs allowed' }
  }

  // Block known metadata hostnames
  const blockedHosts = ['metadata.google.internal', 'metadata.google.com']
  if (blockedHosts.includes(parsed.hostname)) {
    return { valid: false, error: 'Blocked host' }
  }

  // Resolve hostname and check IP
  try {
    const { address } = await dns.lookup(parsed.hostname)
    if (isPrivateIP(address)) {
      return { valid: false, error: 'URL resolves to private IP' }
    }
  } catch {
    return { valid: false, error: 'DNS resolution failed' }
  }

  return { valid: true }
}

function isPrivateIP(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4) return true // IPv6 or invalid — block to be safe

  // Loopback: 127.0.0.0/8
  if (parts[0] === 127) return true
  // Link-local: 169.254.0.0/16
  if (parts[0] === 169 && parts[1] === 254) return true
  // RFC1918: 10.0.0.0/8
  if (parts[0] === 10) return true
  // RFC1918: 172.16.0.0/12
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  // RFC1918: 192.168.0.0/16
  if (parts[0] === 192 && parts[1] === 168) return true
  // 0.0.0.0
  if (parts.every(p => p === 0)) return true

  return false
}

/** Thrown by `fetchPublicUrl` when a URL (or a redirect hop) is not a public HTTP(S) target. */
export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeUrlError'
  }
}

export interface FetchPublicUrlOptions {
  headers?: Record<string, string>
  /** Overall budget for every hop plus reading the body. Default 10s. */
  timeoutMs?: number
  /** Redirects to follow before giving up. Default 5. */
  maxRedirects?: number
  /** Body bytes to read; the rest is discarded. 0 skips the body. Default 2MB. */
  maxBytes?: number
}

export interface FetchPublicUrlResult {
  ok: boolean
  status: number
  headers: Headers
  /** Final URL after redirects. */
  url: string
  /** Body decoded as UTF-8, at most `maxBytes` bytes of it. */
  text: string
  truncated: boolean
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * GET a user-supplied URL without trusting where it leads.
 *
 * `validatePublicUrl` alone only vets the first hostname; a plain `fetch`
 * then follows redirects, so a public URL that 302s to 169.254.169.254 or an
 * RFC1918 host would be fetched. This follows redirects by hand and
 * re-validates every hop (scheme + resolved address) before requesting it.
 *
 * Throws `UnsafeUrlError` for a blocked target or too many redirects, and the
 * underlying fetch / timeout error otherwise.
 */
export async function fetchPublicUrl(
  urlString: string,
  options: FetchPublicUrlOptions = {},
): Promise<FetchPublicUrlResult> {
  const { headers, timeoutMs = 10_000, maxRedirects = 5, maxBytes = 2_000_000 } = options
  const signal = AbortSignal.timeout(timeoutMs)

  let current = urlString
  for (let hop = 0; ; hop++) {
    const check = await validatePublicUrl(current)
    if (!check.valid) {
      throw new UnsafeUrlError(`Blocked URL${hop > 0 ? ' (redirect target)' : ''}: ${check.error}`)
    }

    const response = await fetch(current, { headers, redirect: 'manual', signal })

    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null
    if (location) {
      await response.body?.cancel().catch(() => {})
      if (hop >= maxRedirects) {
        throw new UnsafeUrlError(`Too many redirects (max ${maxRedirects})`)
      }
      try {
        current = new URL(location, current).href
      } catch {
        throw new UnsafeUrlError('Blocked URL (redirect target): Invalid URL')
      }
      continue
    }

    const { text, truncated } = await readCappedText(response, maxBytes)
    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      url: current,
      text,
      truncated,
    }
  }
}

async function readCappedText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false }
  if (maxBytes <= 0) {
    await response.body.cancel().catch(() => {})
    return { text: '', truncated: false }
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let received = 0
  let truncated = false

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const remaining = maxBytes - received
    if (value.byteLength > remaining) {
      text += decoder.decode(value.subarray(0, remaining), { stream: true })
      truncated = true
      await reader.cancel().catch(() => {})
      break
    }
    received += value.byteLength
    text += decoder.decode(value, { stream: true })
  }

  text += decoder.decode()
  return { text, truncated }
}
