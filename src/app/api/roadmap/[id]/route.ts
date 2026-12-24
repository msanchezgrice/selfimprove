import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { createGitHubIssue } from '@/lib/ai/github-issue'
import { getGitHubToken } from '@/lib/github/get-token'
import { runImplementationBrief } from '@/lib/ai/implementation-brief'
import { checkAutoImplementGate } from '@/lib/projects/auto-implement-gate'

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Verify user has access to this roadmap item's project
  const { data: item } = await supabase
    .from('roadmap_items')
    .select('id, project_id')
    .eq('id', id)
    .single()

  if (!item) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const body = await req.json()

  // Allow updating: status, dismiss_reason, feedback_up, feedback_down, rank
  const allowedFields = [
    'status',
    'dismiss_reason',
    'feedback_up',
    'feedback_down',
    'rank',
    'stage',
  ] as const

  const updates: Record<string, unknown> = {}
  for (const field of allowedFields) {
    if (body[field] !== undefined) {
      updates[field] = body[field]
    }
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No valid fields to update' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { error } = await admin
    .from('roadmap_items')
    .update(updates)
    .eq('id', id)

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  // Auto-create GitHub Issue when approved
  let githubIssue: { url: string; number: number } | null = null
  // null = auto-implement was not attempted (not an approval, switched off, or
  // no GitHub token). Otherwise says whether a build was started and, if not, why.
  let autoImplement: ({ started: true } | ({ started: false } & Record<string, unknown>)) | null = null
  if (updates.status === 'approved') {
    const providerToken = await getGitHubToken()
    if (providerToken) {
      try {
        githubIssue = await createGitHubIssue(id, providerToken)
      } catch (err) {
        console.error('[approve] GitHub issue creation failed:', err)
      }
    } else {
      console.warn('[approve] No GitHub provider token — issue not created')
    }

    if (!githubIssue) {
      // build_status not yet set by createGitHubIssue, set it directly
      await admin.from('roadmap_items').update({ build_status: 'approved' }).eq('id', id)
    }

    // Auto-implement if enabled and PRD exists
    if (providerToken) {
      const { data: settings } = await admin
        .from('project_settings')
        .select('automation_implement_enabled')
        .eq('project_id', item.project_id)
        .single()

      // The settings flag is only the user's preference (project_settings is
      // writable from the browser). Whether the org may auto-implement at all
      // is decided by its plan, plus the duplicate-job guard and daily cap.
      // A blocked auto-implement never fails the approval itself.
      const gate = settings?.automation_implement_enabled
        ? await checkAutoImplementGate({ projectId: item.project_id, roadmapItemId: id })
        : null
      if (gate && !gate.allowed) {
        autoImplement = { started: false, ...gate.body }
      }

      if (gate?.allowed) {
        autoImplement = { started: true }
        // v1.1: implementation-brief skill owns the PRD -> build_jobs
        // transition. It resolves repo_map + safety_rules, generates a
        // structured execution packet, clamps it to the project's safety
        // caps, and emits the build_jobs row with the encrypted token.
        runImplementationBrief({
          roadmapItemId: id,
          approvalMode: 'auto_approved',
          githubToken: providerToken,
        })
          .then(async (result) => {
            if (result.buildJobId) {
              await admin
                .from('roadmap_items')
                .update({ build_status: 'queued' })
                .eq('id', id)
            } else {
              console.warn(
                '[approve] implementation-brief produced packet but no build_job was enqueued',
                { itemId: id, runId: result.runId },
              )
            }
          })
          .catch((err: unknown) =>
            console.error('[approve] implementation-brief failed:', err),
          )
      }
    }
  }

  return NextResponse.json({ id, ...updates, githubIssue, autoImplement })
}
