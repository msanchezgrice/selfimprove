import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyGitHubSignature } from '@/lib/auth/verify-secret'
import { normalizeGitHubRepo } from '@/lib/projects/repo-url'

export async function POST(request: Request) {
  // Verify GitHub webhook HMAC-SHA256 signature
  const signature = request.headers.get('x-hub-signature-256')
  const body = await request.text()
  const secret = process.env.GITHUB_WEBHOOK_SECRET
  if (!secret || !signature) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!verifyGitHubSignature(body, signature, secret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  const event = request.headers.get('x-github-event')

  if (event !== 'pull_request') {
    return NextResponse.json({ ignored: true })
  }

  const payload = JSON.parse(body)
  const action = payload.action // opened, closed, merged, etc.
  const pr = payload.pull_request

  if (!pr) return NextResponse.json({ ignored: true })

  const supabase = createAdminClient()

  // Find roadmap item by PR number + repo. PR numbers are only unique within
  // a repo and every tenant shares this webhook secret, so the PR number alone
  // must never select rows: only items whose project points at the repo that
  // sent this event may be touched.
  const repo = normalizeGitHubRepo(pr.base?.repo?.html_url)
  if (!repo) return NextResponse.json({ ignored: true })

  const { data: candidates } = await supabase
    .from('roadmap_items')
    .select('id, status, build_status, projects(repo_url)')
    .eq('pr_number', pr.number)

  const items = (candidates ?? []).filter((item) => {
    const project = item.projects as unknown as { repo_url: string | null } | null
    return normalizeGitHubRepo(project?.repo_url) === repo
  })

  if (items.length === 0) {
    return NextResponse.json({ matched: false })
  }

  for (const item of items) {
    if (pr.merged) {
      await supabase
        .from('roadmap_items')
        .update({ status: 'shipped', build_status: 'merged' })
        .eq('id', item.id)
    } else if (action === 'closed' && !pr.merged) {
      await supabase
        .from('roadmap_items')
        .update({ build_status: 'approved' })
        .eq('id', item.id)
    }
  }

  return NextResponse.json({ matched: items.length, action })
}
