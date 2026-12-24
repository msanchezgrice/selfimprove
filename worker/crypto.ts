import crypto from 'crypto'

const ALGORITHM = 'aes-256-gcm'

function getKey(): Buffer {
  const key = process.env.TOKEN_ENCRYPTION_KEY
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY env var required')
  return Buffer.from(key, 'hex')
}

function decrypt(ciphertext: string): string {
  const [ivHex, tagHex, encryptedHex] = ciphertext.split(':')
  if (!ivHex || !tagHex || !encryptedHex) throw new Error('Invalid encrypted format')
  const iv = Buffer.from(ivHex, 'hex')
  const tag = Buffer.from(tagHex, 'hex')
  const encrypted = Buffer.from(encryptedHex, 'hex')
  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), iv)
  decipher.setAuthTag(tag)
  return decipher.update(encrypted) + decipher.final('utf8')
}

export function looksEncrypted(value: string): boolean {
  const parts = value.split(':')
  return (
    parts.length === 3 &&
    /^[0-9a-f]{32}$/i.test(parts[0]) &&
    /^[0-9a-f]{32}$/i.test(parts[1]) &&
    /^[0-9a-f]+$/i.test(parts[2])
  )
}

/** Decrypt stored token, failing explicitly when ciphertext cannot be decrypted. */
export function decryptIfNeeded(value: string): string {
  if (!looksEncrypted(value)) {
    return value // plaintext (pre-migration)
  }
  return decrypt(value)
}

export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/x-access-token:[^@\s]+@/gi, 'x-access-token:[REDACTED]@')
    .replace(/(Bearer\s+)[A-Za-z0-9._:-]+/gi, '$1[REDACTED]')
    // Bare GitHub tokens (classic/OAuth/user/server/refresh and fine-grained PATs)
    // that show up outside a clone URL or Authorization header.
    .replace(/\b(gh[pousr]_)[A-Za-z0-9_]{20,}/g, '$1[REDACTED]')
    .replace(/\b(github_pat_)[A-Za-z0-9_]{20,}/g, '$1[REDACTED]')
}
