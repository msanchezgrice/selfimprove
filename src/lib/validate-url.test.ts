import { describe, expect, it } from 'vitest'

import { extractHostname, isAllowedOriginDomain } from './validate-url'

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
