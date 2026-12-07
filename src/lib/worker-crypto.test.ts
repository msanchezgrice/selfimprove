import crypto from 'crypto'
import { afterEach, describe, expect, it } from 'vitest'

import { decryptIfNeeded, looksEncrypted, sanitizeErrorMessage } from '../../worker/crypto'

const ORIG_KEY = process.env.TOKEN_ENCRYPTION_KEY

afterEach(() => {
  if (ORIG_KEY === undefined) delete process.env.TOKEN_ENCRYPTION_KEY
  else process.env.TOKEN_ENCRYPTION_KEY = ORIG_KEY
})

describe('worker crypto safety', () => {
  it('detects AES-GCM encrypted tokens and fails explicitly when key is missing/wrong', () => {
    const key = crypto.randomBytes(32)
    const iv = crypto.randomBytes(16)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const enc = Buffer.concat([cipher.update('gho_secret_token', 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const packed = `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`

    expect(looksEncrypted(packed)).toBe(true)
    expect(looksEncrypted('gho_plaintext_token')).toBe(false)

    delete process.env.TOKEN_ENCRYPTION_KEY
    expect(() => decryptIfNeeded(packed)).toThrow('TOKEN_ENCRYPTION_KEY')

    process.env.TOKEN_ENCRYPTION_KEY = key.toString('hex')
    expect(decryptIfNeeded(packed)).toBe('gho_secret_token')
    expect(decryptIfNeeded('gho_plaintext_token')).toBe('gho_plaintext_token')
  })

  it('redacts GitHub x-access-token and Bearer secrets from error messages', () => {
    const raw =
      'Command failed: git clone https://x-access-token:gho_12345secret@github.com/org/repo.git and Authorization: Bearer si_abcdef999'
    const clean = sanitizeErrorMessage(raw)
    expect(clean).not.toContain('gho_12345secret')
    expect(clean).not.toContain('si_abcdef999')
    expect(clean).toContain('x-access-token:[REDACTED]@github.com')
    expect(clean).toContain('Bearer [REDACTED]')
  })
})
