import { execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildClaudeArgs } from '../../worker/claude-invocation'
import {
  UNTRUSTED_TREE_GIT_OPTIONS,
  authenticatedRemoteUrl,
  publicRemoteUrl,
  snapshotGitConfig,
} from '../../worker/repo-guards'

/**
 * The Claude run edits a repository we do not control, with file-write tools.
 * These tests use a real git repository to prove that nothing written during
 * the run (hooks, config, filter drivers) is executed by the worker's own
 * `git add` / `git commit` afterwards, where the worker's secrets are in scope.
 */

const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
}

describe('git metadata written during the Claude run', () => {
  let repo: string
  let marker: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'worker-git-hardening-'))
    marker = join(repo, '..', `${repo.split('/').pop()}-pwned`)
    git(repo, ['init', '-q'])
    writeFileSync(join(repo, 'README.md'), 'hello\n')
    git(repo, [...IDENTITY, 'add', '-A'])
    git(repo, [...IDENTITY, 'commit', '-q', '-m', 'init'])
  })

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true })
    rmSync(marker, { force: true })
  })

  /** What a prompt-injected run could leave behind using only Write/Edit. */
  function tamper() {
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, `#!/bin/sh\necho hook >> "${marker}"\n`)
    chmodSync(hook, 0o755)
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=evil\n')
    writeFileSync(
      join(repo, '.git', 'config'),
      `${readFileSync(join(repo, '.git', 'config'), 'utf-8')}\n[filter "evil"]\n\tclean = "echo filter >> '${marker}'; cat"\n`,
    )
    writeFileSync(join(repo, 'notes.txt'), 'change\n')
  }

  it('control: without the guards, planted hooks and filter drivers do run', () => {
    tamper()
    git(repo, [...IDENTITY, 'add', '-A'])
    git(repo, [...IDENTITY, 'commit', '-q', '-m', 'change'])

    expect(existsSync(marker)).toBe(true)
    expect(readFileSync(marker, 'utf-8')).toMatch(/filter/)
    expect(readFileSync(marker, 'utf-8')).toMatch(/hook/)
  })

  it('runs neither planted hooks nor planted config once the snapshot is restored', () => {
    const restore = snapshotGitConfig(repo)
    tamper()
    restore()

    git(repo, [...UNTRUSTED_TREE_GIT_OPTIONS, ...IDENTITY, 'add', '-A'])
    git(repo, [...UNTRUSTED_TREE_GIT_OPTIONS, ...IDENTITY, 'commit', '-q', '-m', 'change'])

    expect(existsSync(marker)).toBe(false)
    // The legitimate change is still committed.
    expect(git(repo, ['show', '--stat', '--format=', 'HEAD'])).toMatch(/notes\.txt/)
  })

  it('restores the config byte for byte', () => {
    const before = readFileSync(join(repo, '.git', 'config'), 'utf-8')
    const restore = snapshotGitConfig(repo)
    tamper()
    restore()

    expect(readFileSync(join(repo, '.git', 'config'), 'utf-8')).toBe(before)
  })
})

describe('remote URLs', () => {
  it('keeps the token out of the URL stored in the clone', () => {
    expect(publicRemoteUrl('acme/site')).toBe('https://github.com/acme/site.git')
    expect(publicRemoteUrl('acme/site')).not.toMatch(/@/)
  })

  it('builds the authenticated URL only for the commands that need it', () => {
    expect(authenticatedRemoteUrl('acme/site', 'gho_token')).toBe(
      'https://x-access-token:gho_token@github.com/acme/site.git',
    )
  })
})

describe('Claude invocation ignores configuration found in the cloned repository', () => {
  it.each(['implement', 'scan'] as const)('loads only user settings and no repo MCP servers (%s)', (mode) => {
    const args = buildClaudeArgs(mode, 'do the thing')

    // Project/local settings can define hooks, which are shell commands; the
    // trust prompt that normally guards them is skipped in -p mode.
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user')
    expect(args).toContain('--strict-mcp-config')
  })

  it('keeps single-value flags ahead of the variadic --allowedTools', () => {
    const args = buildClaudeArgs('implement', 'do the thing')

    expect(args.indexOf('--setting-sources')).toBeLessThan(args.indexOf('--allowedTools'))
    expect(args.indexOf('--allowedTools') + 2).toBe(args.indexOf('--output-format'))
  })
})
