import { execFileSync, ExecFileSyncOptions } from 'child_process'
import { createClient } from '@supabase/supabase-js'
import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { runClaude } from './claude-invocation'
import { decryptIfNeeded, sanitizeErrorMessage } from './crypto'
import type { BuildJob } from './job-queue'
import { GIT_TIMEOUT_MS, PR_REQUEST_TIMEOUT_MS } from './limits'
import {
  UNTRUSTED_TREE_GIT_OPTIONS,
  assertNoWorkerScaffolding,
  authenticatedRemoteUrl,
  publicRemoteUrl,
  resolveDefaultBranch,
  snapshotGitConfig,
} from './repo-guards'

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
)

function run(cmd: string, args: string[], opts?: ExecFileSyncOptions): string {
  return execFileSync(cmd, args, {
    timeout: GIT_TIMEOUT_MS, // default for git commands; keep MAX_GIT_COMMANDS_PER_JOB in limits.ts in sync
    env: { ...process.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
    encoding: 'utf-8', // must come last so spread can't override to Buffer
  }).trim()
}

export async function processJob(job: BuildJob): Promise<Record<string, unknown>> {
  let githubToken: string
  try {
    githubToken = decryptIfNeeded(job.github_token)
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'decrypt error'
    throw new Error(`Failed to decrypt GitHub token (verify TOKEN_ENCRYPTION_KEY on worker): ${detail}`)
  }
  const workDir = await mkdtemp(join(tmpdir(), 'selfimprove-'))

  try {
    const repoMatch = job.repo_url.match(/github\.com\/([^/]+\/[^/]+)/)
    if (!repoMatch) throw new Error('Invalid repo URL')
    const repo = repoMatch[1].replace(/\.git$/, '')

    console.log(`[worker] Cloning ${repo}...`)
    run('git', ['clone', '--depth', '50', authenticatedRemoteUrl(repo, githubToken), workDir])
    // Do not leave the token in .git/config, where the Claude run could read it.
    run('git', ['remote', 'set-url', 'origin', publicRemoteUrl(repo)], { cwd: workDir })

    if (job.job_type === 'implement') {
      return await runImplement(job, workDir, repo, githubToken)
    } else {
      return await runScan(job, workDir)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(sanitizeErrorMessage(msg))
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function runImplement(job: BuildJob, workDir: string, repo: string, githubToken: string): Promise<Record<string, unknown>> {
  const cwdOpts: ExecFileSyncOptions = { cwd: workDir }

  // The PR base. Read it now: right after the clone HEAD is still the
  // repository's default branch, and a failure here costs no Claude run.
  const defaultBranch = resolveDefaultBranch((args) => run('git', args, cwdOpts))

  // Set git identity for commits
  run('git', [
    'config',
    'user.email',
    process.env.SELFIMPROVE_BOT_EMAIL || 'selfimprove-bot@users.noreply.github.com',
  ], cwdOpts)
  run('git', ['config', 'user.name', 'Ships Itself Bot'], cwdOpts)

  const branchName = `selfimprove/auto-${Date.now()}`
  run('git', ['checkout', '-b', branchName], cwdOpts)

  console.log(`[worker] Running Claude Code for implementation...`)

  // Nothing is written into the work tree: the prompt goes via argv and the
  // worker constraints via --append-system-prompt (see claude-invocation.ts).
  const restoreGitConfig = snapshotGitConfig(workDir)
  let stdout: string
  try {
    stdout = await runClaude({ mode: 'implement', prompt: job.prompt, cwd: workDir, spawn: run })
  } finally {
    restoreGitConfig()
  }

  console.log(`[worker] Claude Code output: ${stdout.slice(0, 500)}`)

  // From here on the work tree and .git/ are untrusted (see repo-guards.ts).
  const git = (args: string[]) => run('git', [...UNTRUSTED_TREE_GIT_OPTIONS, ...args], cwdOpts)

  const diffStat = git(['diff', '--stat'])
  const untrackedFiles = git(['ls-files', '--others', '--exclude-standard'])

  if (!diffStat && !untrackedFiles) {
    throw new Error('Claude Code made no changes')
  }

  git(['add', '-A'])
  assertNoWorkerScaffolding(git(['diff', '--cached', '--name-status', '--no-renames']))
  const commitMsg = `feat: ${job.prompt.slice(0, 50).replace(/"/g, "'").replace(/\n/g, ' ')}...\n\nImplemented by Ships Itself AI`
  git(['commit', '-m', commitMsg])
  git(['push', authenticatedRemoteUrl(repo, githubToken), branchName])

  const prBody = `## Auto-Implementation\n\n${job.prompt.slice(0, 500)}\n\n---\n*Auto-implemented by [Ships Itself](${process.env.NEXT_PUBLIC_APP_URL || 'https://shipsitself.com'})*`

  const prRes = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'Ships Itself-Worker',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: job.prompt.slice(0, 80),
      body: prBody,
      head: branchName,
      base: defaultBranch,
    }),
    signal: AbortSignal.timeout(PR_REQUEST_TIMEOUT_MS),
  })

  if (!prRes.ok) {
    const err = await prRes.text()
    throw new Error(`PR creation failed: ${err}`)
  }

  const pr = (await prRes.json()) as { html_url: string; number: number }

  if (job.roadmap_item_id) {
    await supabase
      .from('roadmap_items')
      .update({
        build_status: 'pr_created',
        pr_url: pr.html_url,
        pr_number: pr.number,
      })
      .eq('id', job.roadmap_item_id)
  }

  return {
    type: 'implement',
    prUrl: pr.html_url,
    prNumber: pr.number,
    branch: branchName,
    claudeOutput: stdout.slice(0, 2000),
  }
}

async function runScan(job: BuildJob, workDir: string): Promise<Record<string, unknown>> {
  console.log(`[worker] Running Claude Code for codebase scan...`)

  // Read-only constraints go via --append-system-prompt; nothing is written into the clone.
  const stdout = await runClaude({ mode: 'scan', prompt: job.prompt, cwd: workDir, spawn: run })

  let findings: Array<Record<string, unknown>> = []
  try {
    const jsonMatch = stdout.match(/\{[\s\S]*"findings"[\s\S]*\}/)
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as { findings?: Array<Record<string, unknown>> }
      findings = parsed.findings || []
    }
  } catch {
    findings = [{ category: 'quality', severity: 'medium', title: 'Codebase Analysis', description: stdout.slice(0, 5000) }]
  }

  if (findings.length > 0) {
    const signals = findings.map(f => ({
      project_id: job.project_id,
      type: 'builder' as const,
      title: (f.title as string) || 'Codebase finding',
      content: (f.description as string) || '',
      metadata: {
        source: 'codebase_scan',
        category: f.category,
        severity: f.severity,
        file: f.file,
        line: f.line,
      },
      weight: f.severity === 'high' ? 4 : f.severity === 'medium' ? 2 : 1,
    }))

    await supabase.from('signals').insert(signals)
  }

  return {
    type: 'scan',
    findingsCount: findings.length,
    findings: findings.slice(0, 20),
  }
}
