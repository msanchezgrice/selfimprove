import { createClient } from '@supabase/supabase-js'
import { processJob } from './process-job.js'
import { runWorkerCycle } from './job-queue.js'

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
)

const POLL_INTERVAL = 30_000 // 30 seconds

const APP_BASE_URL = process.env.APP_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL
const CRON_SECRET = process.env.CRON_SECRET

/**
 * Fire the Next.js job-complete webhook so the application side can run
 * eager post-processing (e.g. `project-enrichment` on a finished scan)
 * without waiting for a nightly sweep. Non-fatal: if the webhook call fails
 * or env is missing, the nightly crons still pick the state up.
 */
async function notifyJobComplete(jobId: string) {
  if (!APP_BASE_URL || !CRON_SECRET) {
    return
  }
  try {
    const res = await fetch(`${APP_BASE_URL.replace(/\/$/, '')}/api/webhooks/job-complete`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CRON_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jobId }),
    })
    if (!res.ok) {
      console.warn(`[worker] job-complete webhook responded ${res.status} for job ${jobId}`)
    }
  } catch (err) {
    console.warn(`[worker] job-complete webhook failed for job ${jobId}:`, err)
  }
}

async function pollForJobs() {
  await runWorkerCycle(supabase, { processJob, notifyJobComplete })
}

async function main() {
  console.log('[worker] Starting Ships Itself worker...')

  while (true) {
    try {
      await pollForJobs()
    } catch (err) {
      console.error('[worker] Poll error:', err)
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL))
  }
}

main()
