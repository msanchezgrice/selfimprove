import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { seedProjectSignals } from '@/lib/ai/cold-start'
import { generateRoadmap } from '@/lib/ai/generate-roadmap'
import { importGitHubIssues } from '@/lib/ai/import-github-issues'
import { getGitHubToken } from '@/lib/github/get-token'
import { queueScanJob } from '@/lib/ai/queue-build'
import { seedProjectBrainPages } from '@/lib/brain/seed-pages'
import { extractHostname } from '@/lib/validate-url'
import { sanitizeProjectSettingsUpdate } from '@/lib/onboarding/settings-update'
import { checkProjectLimit } from '@/lib/projects/project-limit'
import type { ProjectSettingsRow } from '@/lib/types/database'

export async function POST(request: Request) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await request.json()
  const { name, slug, org_id, repo_url, site_url, framework, description, settings } = body

  if (!name || !org_id) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
  }

  // Verify user is member of this org
  const admin = createAdminClient()
  const { data: membership } = await admin
    .from('org_members')
    .select('id')
    .eq('org_id', org_id)
    .eq('user_id', user.id)
    .single()

  if (!membership) {
    return NextResponse.json({ error: 'Not a member of this org' }, { status: 403 })
  }

  // Enforce the plan's project limit before the service-role insert
  const limit = await checkProjectLimit(org_id)
  if (!limit.allowed) {
    return NextResponse.json(limit.body, { status: limit.status })
  }

  // Create project using admin client (bypasses RLS)
  const projectSlug = slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')

  const allowedDomain = extractHostname(site_url)
  const normalizedSiteUrl =
    typeof site_url === 'string' && site_url.trim()
      ? /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(site_url.trim())
        ? site_url.trim()
        : `https://${site_url.trim()}`
      : null

  const { data: project, error } = await admin
    .from('projects')
    .insert({
      org_id,
      name,
      slug: projectSlug,
      repo_url: repo_url || null,
      site_url: normalizedSiteUrl,
      framework: framework || null,
      description: description || null,
      allowed_domains: allowedDomain ? [allowedDomain] : [],
    })
    .select('id')
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  // Update project_settings if custom settings provided (allowlisted fields
  // only, clamped to the org's plan — never the raw request body)
  if (settings && typeof settings === 'object' && project) {
    const sanitized = sanitizeProjectSettingsUpdate(
      settings as Record<string, unknown>,
      limit.tier,
    )
    if (Object.keys(sanitized).length > 0) {
      await admin
        .from('project_settings')
        .update(sanitized)
        .eq('project_id', project.id)
    }
  }

  // Seed baseline brain pages so the resolver has something to load on the
  // first roadmap / PRD run. Non-fatal: enrichment will fill any gaps later.
  if (project) {
    const { data: settingsRow } = await admin
      .from('project_settings')
      .select('*')
      .eq('project_id', project.id)
      .single()

    seedProjectBrainPages(admin, {
      projectId: project.id,
      name,
      description: description ?? null,
      framework: framework ?? null,
      repoUrl: repo_url ?? null,
      siteUrl: site_url ?? null,
      settings: (settingsRow as ProjectSettingsRow) ?? null,
    }).catch((err) => console.error('[projects.POST] seed brain pages failed:', err))
  }

  // Trigger cold-start analysis (non-blocking)
  // After seeding signals, also generate the initial roadmap
  if (normalizedSiteUrl) {
    seedProjectSignals(project.id, normalizedSiteUrl)
      .then((count) => {
        if (count > 0) {
          return generateRoadmap(project.id)
        }
      })
      .catch(() => {})
  }

  // Import GitHub Issues as signals if repo_url is provided (non-blocking)
  if (repo_url) {
    const providerToken = await getGitHubToken()
    if (providerToken) {
      const repoMatch = repo_url.match(/github\.com\/([^/]+\/[^/]+)/)
      if (repoMatch) {
        const repoName = repoMatch[1].replace(/\.git$/, '')
        importGitHubIssues(project.id, repoName, providerToken).catch(() => {})
      }

      // Queue a codebase scan job (non-blocking)
      queueScanJob(project.id, repo_url, providerToken).catch(() => {})
    }
  }

  return NextResponse.json({ id: project.id })
}
