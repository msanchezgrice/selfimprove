import { describe, expect, it } from 'vitest'

import {
  assertNoWorkerScaffolding,
  findScaffoldingViolations,
  resolveDefaultBranch,
} from '../../worker/repo-guards'

/** Fake `git` runner: maps a joined argv to output, or throws like execFileSync does. */
function fakeGit(responses: Record<string, string | Error>) {
  const calls: string[] = []
  const git = (args: string[]): string => {
    const key = args.join(' ')
    calls.push(key)
    const response = responses[key]
    if (response === undefined) throw new Error(`unexpected git ${key}`)
    if (response instanceof Error) throw response
    return response
  }
  return { git, calls }
}

describe('resolveDefaultBranch', () => {
  it.each(['main', 'master', 'develop', 'release/1.x'])(
    'uses the branch checked out by a fresh clone (%s)',
    (branch) => {
      const { git } = fakeGit({ 'symbolic-ref --short HEAD': branch })
      expect(resolveDefaultBranch(git)).toBe(branch)
    },
  )

  it('falls back to origin/HEAD when HEAD is detached', () => {
    const { git } = fakeGit({
      'symbolic-ref --short HEAD': new Error('fatal: ref HEAD is not a symbolic ref'),
      'rev-parse --abbrev-ref origin/HEAD': 'origin/trunk',
    })
    expect(resolveDefaultBranch(git)).toBe('trunk')
  })

  it('fails with a clear error instead of guessing "main"', () => {
    const { git } = fakeGit({
      'symbolic-ref --short HEAD': new Error('fatal: ref HEAD is not a symbolic ref'),
      'rev-parse --abbrev-ref origin/HEAD': new Error('fatal: ambiguous argument'),
    })
    expect(() => resolveDefaultBranch(git)).toThrow(/default branch/i)
  })

  it('does not accept an unresolved origin/HEAD echo as a branch name', () => {
    const { git } = fakeGit({
      'symbolic-ref --short HEAD': '',
      'rev-parse --abbrev-ref origin/HEAD': 'origin/HEAD',
    })
    expect(() => resolveDefaultBranch(git)).toThrow(/default branch/i)
  })
})

describe('worker scaffolding guard', () => {
  it('flags scaffolding files that the commit would newly add at the repo root', () => {
    const staged = ['M\tsrc/app/page.tsx', 'A\tCLAUDE.md', 'A\t.selfimprove-prompt.txt'].join('\n')
    expect(findScaffoldingViolations(staged)).toEqual(['CLAUDE.md', '.selfimprove-prompt.txt'])
  })

  it('allows changes to files the customer repo already tracked', () => {
    const staged = ['M\tCLAUDE.md', 'D\t.selfimprove-prompt.txt', 'M\tsrc/app/page.tsx'].join('\n')
    expect(findScaffoldingViolations(staged)).toEqual([])
  })

  it('ignores same-named files outside the repo root and unrelated additions', () => {
    const staged = ['A\tdocs/CLAUDE.md', 'A\tpackages/x/.selfimprove-prompt.txt', 'A\tsrc/new.ts'].join('\n')
    expect(findScaffoldingViolations(staged)).toEqual([])
  })

  it('handles an empty staged set', () => {
    expect(findScaffoldingViolations('')).toEqual([])
    expect(() => assertNoWorkerScaffolding('')).not.toThrow()
  })

  it('refuses to commit when scaffolding would be added, naming the paths', () => {
    expect(() => assertNoWorkerScaffolding('A\tCLAUDE.md\nM\tREADME.md')).toThrow(/CLAUDE\.md/)
    expect(() => assertNoWorkerScaffolding('A\t.selfimprove-prompt.txt')).toThrow(/\.selfimprove-prompt\.txt/)
    expect(() => assertNoWorkerScaffolding('M\tCLAUDE.md\nA\tsrc/new.ts')).not.toThrow()
  })
})
