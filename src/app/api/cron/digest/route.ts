import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  connectReminderDay,
  connectReminderIdempotencyKey,
  decideConnectReminder,
  sendConnectReminder,
  sendDailyDigest,
} from '@/lib/notifications'
import { verifySecret } from '@/lib/auth/verify-secret'

export const maxDuration = 300
export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization')
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret || !authHeader || !verifySecret(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = createAdminClient()

  // Get all orgs
  const { data: orgs } = await supabase
    .from('orgs')
    .select('id, tier')

  if (!orgs) return NextResponse.json({ sent: 0 })

  let digestsSent = 0
  let remindersSent = 0
  const now = new Date()

  for (const org of orgs) {
    // Send daily digest
    try {
      await sendDailyDigest(org.id)
      digestsSent++
    } catch { /* skip on error */ }

    // Check for incomplete setup and send reminders
    const { data: projects } = await supabase
      .from('projects')
      .select('id, repo_url, org_id, created_at')
      .eq('org_id', org.id)

    if (!projects || projects.length === 0) continue

    for (const project of projects) {
      // Reminders go out only on specific project-age days (see
      // connectReminderDay), never "every day while something is missing".
      // Skip the per-project lookups on every other day.
      if (connectReminderDay(project.created_at, now) === null) continue

      const { data: settings } = await supabase
        .from('project_settings')
        .select('widget_enabled, posthog_api_key, sentry_dsn')
        .eq('project_id', project.id)
        .single()

      const decision = decideConnectReminder({
        createdAt: project.created_at,
        now,
        tier: org.tier,
        repoUrl: project.repo_url,
        settings,
      })
      if (!decision.send || decision.day === null) continue

      const { data: members } = await supabase
        .from('org_members')
        .select('user_id')
        .eq('org_id', org.id)
        .eq('role', 'owner')
        .limit(1)
        .single()

      if (members) {
        await sendConnectReminder(members.user_id, org.id, decision.missing, {
          idempotencyKey: connectReminderIdempotencyKey(project.id, decision.day),
        }).catch(() => {})
        remindersSent++
      }
    }
  }

  return NextResponse.json({ digestsSent, remindersSent })
}
