import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import robots from './robots'
import sitemap from './sitemap'
import { metadata as homeMetadata } from './page'
import { metadata as setupMetadata } from './setup/page'
import { metadata as proposalsMetadata } from './proposals/page'
import { SITE_URL } from '@/lib/site-config'

describe('public SEO metadata', () => {
  it('publishes a crawlable robots policy with a sitemap', () => {
    const result = robots()
    expect(result.rules).toEqual({
      userAgent: '*',
      allow: '/',
      disallow: ['/dashboard/', '/onboarding', '/auth/'],
    })
    expect(result.sitemap).toBe(`${SITE_URL}/sitemap.xml`)
  })

  it('lists the actual public routes and excludes authenticated surfaces', () => {
    const urls = sitemap().map((entry) => entry.url)
    expect(urls).toEqual(
      expect.arrayContaining([
        SITE_URL,
        `${SITE_URL}/pricing`,
        `${SITE_URL}/docs`,
        `${SITE_URL}/blog`,
        `${SITE_URL}/privacy`,
        `${SITE_URL}/terms`,
      ]),
    )
    expect(urls.some((url) => url.includes('/dashboard'))).toBe(false)
  })

  it('gives home and setup distinct canonicals and marks internal proposals noindex', () => {
    expect(homeMetadata.alternates?.canonical).toBe('/')
    expect(setupMetadata.alternates?.canonical).toBe('/setup')
    expect(proposalsMetadata.robots).toEqual({ index: false, follow: false })
  })

  it('publishes /llms.txt for AI agent discovery', () => {
    const llmsPath = path.join(process.cwd(), 'public', 'llms.txt')
    expect(fs.existsSync(llmsPath)).toBe(true)
    expect(fs.readFileSync(llmsPath, 'utf8')).toContain('https://shipsitself.com')
  })
})
