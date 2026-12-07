import { NextResponse } from 'next/server'

import { createAdminClient } from '@/lib/supabase/admin'
import { runDailyPipeline } from '@/lib/brain/daily-pipeline'
import { verifySecret } from '@/lib/auth/verify-secret'

/**
 * Daily brain pipeline cron.
 *
 * Calls the SAME orchestrator the manual "Refresh now" button uses, so
 * there's exactly one code path the user has to reason about:
 *
 *   rollup → synthesize → cluster → recycle → rerank → register/alert → PRD
 *
 * Runs daily at 7am UTC (vercel.json). Safe to run more often — every step
 * is idempotent.
 */
export const maxDuration = 300
export const dynamic = 'force-dynamic'

const PROJECT_BATCH_CONCURRENCY = 5
const PIPELINE_DEADLINE_MS = 150_000
const LOOP_STOP_MS = 220_000

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization')
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret || !authHeader || !verifySecret(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = createAdminClient()
  const targetProjectId = new URL(request.url).searchParams.get('projectId')?.trim() || null

  // All active projects (least-recently-updated first so any >5 overflow rotates fairly).
  let query = supabase
    .from('projects')
    .select('id')
    .eq('status', 'active')
    .order('updated_at', { ascending: true })
    .limit(200)

  if (targetProjectId) {
    query = query.eq('id', targetProjectId)
  }

  const { data: projects } = await query

  const ids = (projects ?? []).map((p: { id: string }) => p.id)
  const summaries: Array<{ projectId: string; durationMs: number }> = []
  const errors: string[] = []

  const loopStarted = Date.now()
  const deadlineMs = loopStarted + PIPELINE_DEADLINE_MS
  let timedOut = false

  for (let i = 0; i < ids.length; i += PROJECT_BATCH_CONCURRENCY) {
    if (Date.now() - loopStarted > LOOP_STOP_MS) {
      timedOut = true
      break
    }
    const batch = ids.slice(i, i + PROJECT_BATCH_CONCURRENCY)
    await Promise.all(
      batch.map(async (projectId) => {
        try {
          const result = await runDailyPipeline(supabase, projectId, {
            source: 'cron',
            prdLimit: 1,
            deadlineMs,
          })
          summaries.push({ projectId, durationMs: result.durationMs })
          await supabase
            .from('projects')
            .update({ updated_at: new Date().toISOString() })
            .eq('id', projectId)
        } catch (err) {
          errors.push(
            `${projectId}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }),
    )
  }

  return NextResponse.json({
    processed: summaries.length,
    timedOut,
    total: ids.length,
    summaries,
    errors,
  })
}
