import { describe, expect, it } from 'vitest'
import { resolveTier, tierFromOrgEmbed } from './org-tier'

describe('resolveTier', () => {
  it('passes through known tiers', () => {
    expect(resolveTier('free')).toBe('free')
    expect(resolveTier('pro')).toBe('pro')
    expect(resolveTier('autonomous')).toBe('autonomous')
  })

  it('fails closed to free for anything else', () => {
    for (const bad of [null, undefined, '', 'enterprise', 'PRO', 3, {}, 'constructor', 'toString']) {
      expect(resolveTier(bad), String(bad)).toBe('free')
    }
  })
})

describe('tierFromOrgEmbed', () => {
  it('reads the tier from a PostgREST orgs(tier) embed in either shape', () => {
    expect(tierFromOrgEmbed({ tier: 'pro' })).toBe('pro')
    expect(tierFromOrgEmbed([{ tier: 'autonomous' }])).toBe('autonomous')
  })

  it('fails closed to free when the org could not be resolved', () => {
    expect(tierFromOrgEmbed(null)).toBe('free')
    expect(tierFromOrgEmbed(undefined)).toBe('free')
    expect(tierFromOrgEmbed([])).toBe('free')
    expect(tierFromOrgEmbed({})).toBe('free')
  })
})
