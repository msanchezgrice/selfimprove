import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

/** Runs `git <args>` in the cloned repo and returns trimmed stdout; throws on failure. */
export type GitRunner = (args: string[]) => string

/**
 * The repository's default branch, read from a fresh clone. Must be called
 * right after `git clone`, before any `checkout -b`: at that point HEAD is the
 * remote's default branch. Used as the PR base so repos on `master`,
 * `develop`, etc. do not fail at PR creation.
 */
export function resolveDefaultBranch(git: GitRunner): string {
  try {
    const branch = git(['symbolic-ref', '--short', 'HEAD'])
    if (branch) return branch
  } catch {
    // Detached HEAD: fall through to the remote's HEAD.
  }

  try {
    const remoteHead = git(['rev-parse', '--abbrev-ref', 'origin/HEAD'])
    if (remoteHead && remoteHead !== 'origin/HEAD') return remoteHead.replace(/^origin\//, '')
  } catch {
    // Handled below.
  }

  throw new Error('Could not determine the default branch of the repository')
}

/**
 * Files earlier worker versions wrote into the customer's work tree. The
 * worker no longer writes them; this list only backs the pre-commit guard.
 */
export const WORKER_SCAFFOLDING_PATHS = ['CLAUDE.md', '.selfimprove-prompt.txt']

/**
 * Given `git diff --cached --name-status --no-renames` output, return the
 * scaffolding paths the commit would newly add. Paths the customer repo
 * already tracked show up as M/D (not A) and are allowed.
 */
export function findScaffoldingViolations(stagedNameStatus: string): string[] {
  const violations: string[] = []
  for (const line of stagedNameStatus.split('\n')) {
    const [status, path] = line.split('\t')
    if (status === 'A' && WORKER_SCAFFOLDING_PATHS.includes(path)) violations.push(path)
  }
  return violations
}

/** Defence in depth: refuse to commit worker scaffolding into a customer repo. */
export function assertNoWorkerScaffolding(stagedNameStatus: string): void {
  const violations = findScaffoldingViolations(stagedNameStatus)
  if (violations.length > 0) {
    throw new Error(
      `Refusing to commit worker scaffolding that the repository did not already track: ${violations.join(', ')}`,
    )
  }
}

// ---------------------------------------------------------------------------
// Untrusted work tree
// ---------------------------------------------------------------------------
//
// Claude edits a repository we do not control, with file-write tools, and its
// instructions are derived from end-user feedback. Anything it can leave
// behind in the clone must not be executed by the worker's own git commands,
// which run with the worker's secrets in their environment.

/** Remote URL stored in the clone's `.git/config`: no credentials, so the run cannot read them. */
export function publicRemoteUrl(repo: string): string {
  return `https://github.com/${repo}.git`
}

/** Remote URL carrying the token. Pass it on the command line of clone/push only; never store it. */
export function authenticatedRemoteUrl(repo: string, githubToken: string): string {
  return `https://x-access-token:${githubToken}@github.com/${repo}.git`
}

/**
 * Options for every git command that runs after Claude has had write access.
 * Hooks are looked up in an empty location, so a planted `.git/hooks/*` never
 * runs; fsmonitor is the other config key git executes on plain status/add.
 * Command-line `-c` wins over anything written to `.git/config`.
 */
export const UNTRUSTED_TREE_GIT_OPTIONS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']

/**
 * Remember `.git/config` before the Claude run; the returned function puts it
 * back. Restoring drops anything added during the run that git would execute
 * (filter drivers, diff/merge drivers, aliases, `include` paths, sshCommand).
 */
export function snapshotGitConfig(workDir: string): () => void {
  const configPath = join(workDir, '.git', 'config')
  const original = readFileSync(configPath)
  return () => writeFileSync(configPath, original)
}
