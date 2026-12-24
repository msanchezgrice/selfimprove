import { describe, expect, it } from 'vitest'
import { normalizeGitHubRepo } from './repo-url'

describe('normalizeGitHubRepo', () => {
  it('reduces every stored URL form of the same repo to one lowercase owner/repo key', () => {
    const forms = [
      'https://github.com/Acme/Widgets',
      'https://github.com/acme/widgets.git',
      'https://github.com/acme/widgets/',
      'https://github.com/acme/widgets.git/',
      'http://www.github.com/ACME/WIDGETS',
      'github.com/acme/widgets',
      'git@github.com:acme/widgets.git',
      'https://github.com/acme/widgets/tree/main',
      '  https://github.com/acme/widgets  ',
    ]
    for (const form of forms) {
      expect(normalizeGitHubRepo(form), form).toBe('acme/widgets')
    }
  })

  it('keeps dots and dashes that are part of the repo name', () => {
    expect(normalizeGitHubRepo('https://github.com/acme/next.js')).toBe('acme/next.js')
    expect(normalizeGitHubRepo('https://github.com/acme/my-repo.git')).toBe('acme/my-repo')
  })

  it('does not confuse a repo with one that merely shares a prefix', () => {
    expect(normalizeGitHubRepo('https://github.com/acme/widgets-pro')).not.toBe(
      normalizeGitHubRepo('https://github.com/acme/widgets'),
    )
  })

  it('returns null for anything that is not a github.com repo URL', () => {
    for (const bad of [
      null,
      undefined,
      '',
      'not a url',
      'https://github.com/acme',
      'https://gitlab.com/acme/widgets',
      'https://evil.example/github.com/acme/widgets',
      'https://github.com.evil.example/acme/widgets',
      42,
    ]) {
      expect(normalizeGitHubRepo(bad), String(bad)).toBeNull()
    }
  })
})
