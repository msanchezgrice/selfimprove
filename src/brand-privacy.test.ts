import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Brand-privacy guard.
 *
 * Nothing that ships to the public site, the public repository's docs, or the
 * built bundle may carry the founder's personal name or personal GitHub
 * handle. The brand is "Ships Itself" (Ships Itself Team <team@shipsitself.com>).
 *
 * The patterns are assembled from fragments so this file never contains the
 * strings it forbids.
 */
const ROOT = path.resolve(__dirname, '..')

const HANDLE = ['msanchez', 'grice'].join('')
const FORBIDDEN: Array<{ label: string; pattern: RegExp }> = [
  { label: 'personal GitHub handle', pattern: new RegExp(HANDLE, 'i') },
  {
    label: 'personal surname',
    pattern: new RegExp(['sanchez', '[\\s._-]*', 'grice'].join(''), 'i'),
  },
  { label: 'personal first name', pattern: new RegExp(`\\b${['mig', 'uel'].join('')}`, 'i') },
]

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.html', '.json',
  '.md', '.mdx', '.txt', '.xml', '.svg', '.webmanifest', '.yml', '.yaml', '.sql', '.toml',
])

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.vercel', 'cache'])

function collectFiles(target: string, out: string[] = []): string[] {
  if (!existsSync(target)) return out
  const stat = statSync(target)
  if (stat.isFile()) {
    if (TEXT_EXTENSIONS.has(path.extname(target))) out.push(target)
    return out
  }
  for (const entry of readdirSync(target)) {
    if (SKIP_DIRS.has(entry)) continue
    collectFiles(path.join(target, entry), out)
  }
  return out
}

function findViolations(files: string[]): string[] {
  const violations: string[] = []
  for (const file of files) {
    if (file === __filename) continue
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, index) => {
      for (const { label, pattern } of FORBIDDEN) {
        if (pattern.test(line)) {
          violations.push(`${path.relative(ROOT, file)}:${index + 1} (${label})`)
        }
      }
    })
  }
  return violations
}

describe('brand privacy', () => {
  it('ships no personal name or handle in app source or public assets', () => {
    const files = [
      ...collectFiles(path.join(ROOT, 'src')),
      ...collectFiles(path.join(ROOT, 'public')),
      ...collectFiles(path.join(ROOT, 'worker')),
      ...collectFiles(path.join(ROOT, 'supabase')),
      ...collectFiles(path.join(ROOT, 'scripts')),
    ]
    expect(files.length).toBeGreaterThan(50)
    expect(findViolations(files)).toEqual([])
  })

  it('ships no personal name or handle in repository docs', () => {
    const rootDocs = readdirSync(ROOT)
      .filter((entry) => /\.(md|txt)$/i.test(entry))
      .map((entry) => path.join(ROOT, entry))
    const files = [
      ...rootDocs,
      ...collectFiles(path.join(ROOT, 'docs')),
      ...collectFiles(path.join(ROOT, 'thoughts')),
    ]
    expect(files.length).toBeGreaterThan(3)
    expect(findViolations(files)).toEqual([])
  })

  it('ships no personal name or handle in the rendered production bundle', () => {
    // Only meaningful after `next build`; CI runs tests before building, so an
    // absent bundle is not a failure. `npm run build && npx vitest run
    // src/brand-privacy.test.ts` checks the real rendered output.
    const buildDir = path.join(ROOT, '.next')
    const targets = [
      path.join(buildDir, 'server', 'app'),
      path.join(buildDir, 'static'),
    ].filter((dir) => existsSync(dir))
    if (targets.length === 0) return

    const files: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry)
        const stat = statSync(full)
        if (stat.isDirectory()) walk(full)
        else if (/\.(html|js|css|json|txt|xml|rsc|body|meta)$/.test(entry)) files.push(full)
      }
    }
    targets.forEach(walk)
    expect(files.length).toBeGreaterThan(0)
    expect(findViolations(files)).toEqual([])
  })
})
