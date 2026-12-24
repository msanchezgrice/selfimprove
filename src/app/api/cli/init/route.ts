import { NextResponse } from 'next/server'
import { authenticateApiKey, getGitHubTokenFromApiKey } from '@/lib/auth/api-key'
import { createAdminClient } from '@/lib/supabase/admin'
import { queueScanJob } from '@/lib/ai/queue-build'
import { seedProjectSignals } from '@/lib/ai/cold-start'
import { importGitHubIssues } from '@/lib/ai/import-github-issues'
import crypto from 'crypto'
import { encrypt } from '@/lib/crypto'
import { APP_ORIGIN, getAuthCallbackUrl } from '@/lib/app-routes'
import { findAccountForGitHubUser, trustedGitHubEmail } from '@/lib/auth/github-account-match'
import { checkProjectLimit } from '@/lib/projects/project-limit'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://shipsitself.com'

async function authenticateGitHub(token: string): Promise<{ userId: string; orgId: string; githubToken: string; loginUrl: string | null; isNewUser: boolean } | null> {
  // Verify the GitHub token by calling GitHub API
  const ghRes = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Ships-Itself-App' },
  })
  if (!ghRes.ok) return null

  const ghUser = await ghRes.json()
  const username = ghUser.login
  // The numeric id is the only GitHub identifier that is never reassigned;
  // without it (and a login) there is nothing safe to bind an account to.
  if (typeof ghUser.id !== 'number' || typeof username !== 'string' || !username) return null
  const displayName = ghUser.name || username

  // Only an address GitHub vouches for: the public profile email, else the
  // verified primary one (handles private email settings). Never an
  // unverified entry.
  let emails: unknown = null
  if (!ghUser.email) {
    const emailsRes = await fetch('https://api.github.com/user/emails', {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Ships-Itself-App' },
    })
    if (emailsRes.ok) emails = await emailsRes.json()
  }
  const email =
    trustedGitHubEmail(ghUser.email, emails) ?? `${username}@users.noreply.github.com`

  const supabase = createAdminClient()

  // Find the existing account for this GitHub user: by the GitHub numeric id
  // on the account's linked identity (handles OAuth email mismatch), else by
  // the trusted email. user_metadata is user-editable and is never a match.
  const existingUser = await findAccountForGitHubUser(supabase.auth.admin, {
    id: ghUser.id,
    login: username,
    email,
  })

  let userId: string
  let orgId: string

  if (existingUser) {
    userId = existingUser.id

    // Get their org
    const { data: membership } = await supabase
      .from('org_members')
      .select('org_id')
      .eq('user_id', userId)
      .limit(1)
      .single()

    if (!membership) return null
    orgId = membership.org_id

    // Update GitHub token (encrypted at rest)
    await supabase
      .from('org_members')
      .update({ github_token: encrypt(token) })
      .eq('user_id', userId)

    return { userId, orgId, githubToken: token, loginUrl: null, isNewUser: false }
  }

  // New user — create via Supabase admin API
  {
    const { data: newUser, error: userError } = await supabase.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { full_name: displayName, avatar_url: ghUser.avatar_url, provider: 'github' },
    })

    if (userError || !newUser.user) return null
    userId = newUser.user.id

    // Create org + membership
    const slug = displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
    const { data: org } = await supabase
      .from('orgs')
      .insert({ name: `${displayName}'s Team`, slug: `${slug}-${Date.now()}` })
      .select('id')
      .single()

    if (!org) return null
    orgId = org.id

    await supabase
      .from('org_members')
      .insert({ org_id: orgId, user_id: userId, role: 'owner', github_token: encrypt(token) })

    // Generate API key for future use
    const apiKey = `si_${crypto.randomBytes(24).toString('hex')}`
    const apiKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex')
    const apiKeyHint = `${apiKey.slice(0, 11)}…${apiKey.slice(-4)}`
    await supabase
      .from('org_members')
      .update({ api_key_hash: apiKeyHash, api_key_hint: apiKeyHint })
      .eq('user_id', userId)

    // Generate magic login link so user can access dashboard without separate signup
    let loginUrl: string | null = null
    const { data: linkData } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: {
        redirectTo: getAuthCallbackUrl(),
      },
    })
    if (linkData?.properties?.action_link) {
      loginUrl = linkData.properties.action_link
    }

    return { userId, orgId, githubToken: token, loginUrl, isNewUser: true }
  }
}

export async function POST(request: Request) {
  const authHeader = request.headers.get('authorization')
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null

  let auth: { userId?: string; orgId: string } | null = null
  let githubToken: string | null = null
  let loginUrl: string | null = null
  let isNewUser = false

  if (bearerToken?.startsWith('si_')) {
    auth = await authenticateApiKey(request)
    githubToken = await getGitHubTokenFromApiKey(request)
  } else if (bearerToken?.startsWith('gho_') || bearerToken?.startsWith('ghp_') || bearerToken?.startsWith('github_pat_')) {
    const ghAuth = await authenticateGitHub(bearerToken)
    if (ghAuth) {
      auth = { orgId: ghAuth.orgId }
      githubToken = ghAuth.githubToken
      loginUrl = ghAuth.loginUrl
      isNewUser = ghAuth.isNewUser
    }
  }

  if (!auth) {
    return NextResponse.json({
      error: 'Authentication required.',
      options: [
        'Pass your GitHub token: Authorization: Bearer ghp_... (auto-creates account)',
        'Or your Ships Itself API key: Authorization: Bearer si_...',
        'Get a GitHub token by running: gh auth token',
      ],
    }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const { repo_url, site_url, name, framework, priority } = body as {
    repo_url?: string; site_url?: string; name?: string; framework?: string; priority?: string
  }

  if (!repo_url && !name) {
    return NextResponse.json({
      error: 'Provide at least repo_url or name',
      example: {
        repo_url: 'https://github.com/owner/repo',
        site_url: 'https://your-site.com',
        name: 'My Project',
        framework: 'nextjs',
        priority: 'balanced',
      },
    }, { status: 400 })
  }

  const supabase = createAdminClient()

  // Derive project name from repo if not provided
  const projectName = name || repo_url?.split('/').pop()?.replace(/\.git$/, '') || 'My Project'
  const slug = projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')

  // Check for duplicate
  const { data: existing } = await supabase
    .from('projects')
    .select('id, slug')
    .eq('org_id', auth.orgId)
    .eq('slug', slug)
    .single()

  if (existing) {
    return NextResponse.json({
      message: 'Project already exists',
      project_id: existing.id,
      slug: existing.slug,
      dashboard_url: `${APP_ORIGIN}/dashboard/${existing.slug}/roadmap`,
      widget_snippet: `<script src="${APP_URL}/widget.js" data-project="${existing.id}"></script>`,
    })
  }

  // Enforce the plan's project limit before the service-role insert
  const limit = await checkProjectLimit(auth.orgId)
  if (!limit.allowed) {
    return NextResponse.json(
      limit.status === 403
        ? { ...limit.body, upgrade_url: `${APP_URL}/pricing` }
        : limit.body,
      { status: limit.status },
    )
  }

  // Create project
  const { data: project, error } = await supabase
    .from('projects')
    .insert({
      org_id: auth.orgId,
      name: projectName,
      slug,
      repo_url: repo_url || null,
      site_url: site_url || null,
      framework: framework || null,
      allowed_domains: site_url ? (() => { try { return [new URL(site_url).hostname] } catch { return [] } })() : [],
    })
    .select('id, slug')
    .single()

  if (error || !project) {
    return NextResponse.json({ error: error?.message || 'Failed to create project' }, { status: 500 })
  }

  // Update settings if priority specified
  if (priority) {
    await supabase
      .from('project_settings')
      .update({ automation_roi_focus: priority })
      .eq('project_id', project.id)
  }

  // Fire background tasks (githubToken already set from auth above)

  if (site_url) {
    seedProjectSignals(project.id, site_url).catch(() => {})
  }

  if (repo_url && githubToken) {
    const repoMatch = repo_url.match(/github\.com\/([^/]+\/[^/]+)/)
    if (repoMatch) {
      const repoName = repoMatch[1].replace(/\.git$/, '')
      importGitHubIssues(project.id, repoName, githubToken).catch(() => {})
      queueScanJob(project.id, repo_url, githubToken).catch(() => {})
    }
  }

  const dashboardUrl = `${APP_ORIGIN}/dashboard/${project.slug}/roadmap`
  const widgetSnippet = `<script src="${APP_URL}/widget.js" data-project="${project.id}"></script>`

  const agentInstructions = `## Ships Itself Integration
This project uses Ships Itself for AI product management.
Dashboard: ${dashboardUrl}
Widget: ${APP_URL}/widget.js (project: ${project.id})
Signals API: ${APP_URL}/api/signals

### For coding agents
- A feedback widget collects user signals from the live site
- Signals feed an AI-generated product roadmap with PRDs
- When implementing features, check the roadmap for acceptance criteria
- POST feedback to /api/signals with {project_id: "${project.id}", type: "feedback", content: "..."}`

  return NextResponse.json({
    success: true,
    is_new_user: isNewUser,
    project_id: project.id,
    slug: project.slug,
    dashboard_url: loginUrl || dashboardUrl,
    login_url: loginUrl || null,
    widget_snippet: widgetSnippet,
    agent_instructions: agentInstructions,
    next_steps: [
      loginUrl
        ? `Open this URL to sign in and view your dashboard: ${loginUrl}`
        : `Open your dashboard: ${dashboardUrl}`,
      'Your roadmap will populate within minutes as scans complete.',
      'You can add the feedback widget and configure settings from the dashboard.',
    ],
    scans: {
      site_scan: site_url ? 'queued' : 'skipped (no site_url)',
      codebase_scan: repo_url && githubToken ? 'queued' : 'skipped (no repo or token)',
      github_issues: repo_url && githubToken ? 'importing' : 'skipped',
    },
  })
}
