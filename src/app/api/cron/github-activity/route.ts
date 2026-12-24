import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { SIGNAL_WEIGHTS } from '@/lib/constants/signal-weights'
import { verifySecret } from '@/lib/auth/verify-secret'
import { decryptIfNeeded } from '@/lib/crypto'

export const maxDuration = 300
export const dynamic = 'force-dynamic'

/** The fields of a GitHub REST "list repository issues" item this job reads. */
interface GitHubIssue {
  number: number
  title: string
  body?: string | null
  html_url: string
  created_at: string
  /** Present only when the "issue" is actually a pull request. */
  pull_request?: unknown
  labels?: Array<string | { name?: string | null }>
  user?: { login?: string } | null
}

function labelNames(issue: GitHubIssue): string[] {
  return (issue.labels ?? [])
    .map((label) => (typeof label === 'string' ? label : label.name))
    .filter((name): name is string => typeof name === 'string')
}

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization')
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret || !authHeader || !verifySecret(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = createAdminClient()

  const { data: projects } = await supabase
    .from('projects')
    .select('id, repo_url, org_id')
    .eq('status', 'active')
    .not('repo_url', 'is', null)

  if (!projects) return NextResponse.json({ imported: 0 })

  let totalImported = 0
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  for (const project of projects) {
    if (!project.repo_url) continue

    const repoMatch = project.repo_url.match(/github\.com\/([^/]+\/[^/]+)/)
    if (!repoMatch) continue
    const repo = repoMatch[1].replace(/\.git$/, '')

    // Get GitHub token
    const { data: member } = await supabase
      .from('org_members')
      .select('github_token')
      .eq('org_id', project.org_id)
      .eq('role', 'owner')
      .not('github_token', 'is', null)
      .limit(1)
      .single()

    if (!member?.github_token) continue

    try {
      // Fetch recent issues (created in last 24h)
      const issuesRes = await fetch(
        `https://api.github.com/repos/${repo}/issues?state=open&since=${oneDayAgo}&per_page=20&sort=created`,
        {
          headers: {
            Authorization: `Bearer ${decryptIfNeeded(member.github_token)}`,
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': 'Ships-Itself-App',
          },
        }
      )

      if (!issuesRes.ok) continue
      const issues: GitHubIssue[] = await issuesRes.json()

      // Filter: only new issues (not PRs), created after our cutoff
      const newIssues = issues.filter((i) =>
        !i.pull_request &&
        new Date(i.created_at) > new Date(oneDayAgo)
      )

      if (newIssues.length === 0) continue

      // Check which issues we've already imported. Match on the issue's own
      // identity, not on signal type: bug/chore/infra issues are stored as
      // 'error'/'builder' signals, so a type='feedback' filter re-imported
      // them on every run inside the 24h lookback. The query narrows by issue
      // number (plain digits on the wire); the URL comparison below is what
      // decides, so a project that switched repos does not lose issue #N of
      // the new repo to issue #N of the old one.
      const { data: existingSignals, error: existingError } = await supabase
        .from('signals')
        .select('metadata')
        .eq('project_id', project.id)
        .in('metadata->>issue_number', newIssues.map((i) => String(i.number)))

      if (existingError) {
        // Without the lookup we cannot tell new from already-imported; skip
        // this run rather than insert duplicates. The next run retries.
        console.error('[github-activity] dedupe lookup failed', {
          projectId: project.id,
          message: existingError.message,
        })
        continue
      }

      const existingIssueUrls = new Set(
        (existingSignals || [])
          .map((s) => (s.metadata as { issue_url?: unknown } | null)?.issue_url)
          .filter((url): url is string => typeof url === 'string')
      )

      const signals = newIssues
        .filter((i) => !existingIssueUrls.has(i.html_url))
        .map((issue) => {
          const names = labelNames(issue)
          const labels = names.map((name) => name.toLowerCase())
          let type: 'feedback' | 'error' | 'builder' = 'feedback'
          if (labels.some((l) => l.includes('bug') || l.includes('error'))) type = 'error'
          else if (labels.some((l) => l.includes('chore') || l.includes('infra'))) type = 'builder'

          return {
            project_id: project.id,
            type,
            title: `GitHub #${issue.number}: ${issue.title}`,
            content: issue.body?.slice(0, 2000) || issue.title,
            metadata: {
              source: 'github_activity',
              issue_number: issue.number,
              issue_url: issue.html_url,
              labels: names,
              author: issue.user?.login,
            },
            weight: SIGNAL_WEIGHTS[type] ?? 1,
          }
        })

      if (signals.length > 0) {
        const { error: insertError } = await supabase.from('signals').insert(signals)
        if (insertError) {
          console.error('[github-activity] signal insert failed', {
            projectId: project.id,
            count: signals.length,
            message: insertError.message,
          })
          continue
        }
        totalImported += signals.length
      }
    } catch (err) {
      console.error('[github-activity] project failed', {
        projectId: project.id,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return NextResponse.json({ imported: totalImported, projects: projects.length })
}
