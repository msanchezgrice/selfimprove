import { describe, expect, it } from 'vitest'

import { sanitizeErrorMessage } from '../../worker/crypto'

describe('worker error redaction', () => {
  it('redacts bare GitHub tokens that are not part of a clone URL or Bearer header', () => {
    const tokens = [
      'ghp_abcdefghijklmnopqrstuvwxyzABCDEF0123',
      'gho_abcdefghijklmnopqrstuvwxyzABCDEF0123',
      'ghs_abcdefghijklmnopqrstuvwxyzABCDEF0123',
      'ghu_abcdefghijklmnopqrstuvwxyzABCDEF0123',
      'ghr_abcdefghijklmnopqrstuvwxyzABCDEF0123',
      'github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg',
    ]

    for (const token of tokens) {
      const clean = sanitizeErrorMessage(`remote: Invalid credentials for token ${token}. fatal: exit 128`)
      expect(clean).not.toContain(token)
      expect(clean).toContain('[REDACTED]')
      expect(clean).toContain('remote: Invalid credentials for token')
      expect(clean).toContain('fatal: exit 128')
    }
  })

  it('redacts a token embedded in JSON or a quoted string', () => {
    const clean = sanitizeErrorMessage('{"token":"ghs_abcdefghijklmnopqrstuvwxyzABCDEF0123","ok":false}')
    expect(clean).not.toContain('ghs_abcdefghijklmnopqrstuvwxyzABCDEF0123')
    expect(clean).toContain('"ok":false')
  })

  it('keeps the existing clone-URL and Bearer redaction output unchanged', () => {
    const clean = sanitizeErrorMessage(
      'git clone https://x-access-token:gho_abcdefghijklmnopqrstuvwxyzABCDEF0123@github.com/org/repo.git; Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyzABCDEF0123',
    )
    expect(clean).toContain('x-access-token:[REDACTED]@github.com/org/repo.git')
    expect(clean).toContain('Bearer [REDACTED]')
    expect(clean).not.toContain('abcdefghijklmnopqrstuvwxyz')
  })

  it('leaves ordinary text that merely resembles a prefix alone', () => {
    const message = 'Could not find branch ghp_ or file github_pat_notes.md'
    expect(sanitizeErrorMessage(message)).toBe(message)
  })
})
