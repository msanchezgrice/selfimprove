import type { SupabaseClient } from '@supabase/supabase-js'
import { sanitizeErrorMessage } from './crypto'
import { STALE_JOB_THRESHOLD_MS } from './limits'

/** The part of the Supabase client the queue needs; lets tests pass a fake. */
export type QueueDb = Pick<SupabaseClient, 'from'>

export interface BuildJob {
  id: string
  roadmap_item_id: string | null
  project_id: string
  job_type: 'implement' | 'scan'
  status: 'pending' | 'running' | 'completed' | 'failed'
  repo_url: string
  github_token: string
  prompt: string
  error: string | null
  started_at: string | null
}

/**
 * Prefix written to `build_jobs.error` when a stalled job is put back in the
 * queue. There is no attempts column, so this marker is what bounds recovery
 * to a single requeue: a stale job that already carries it is failed instead.
 * It survives claiming and is cleared when the job completes or fails.
 */
export const REQUEUE_MARKER = '[requeued-after-stall]'

const STALLED_TWICE_ERROR =
  'Job stalled twice: the worker stopped responding during two separate attempts, so it was not retried again.'

/** How many of the oldest pending jobs to try when another worker wins a claim. */
const CLAIM_CANDIDATES = 5

function dbError(action: string, error: { message: string }): Error {
  return new Error(`${action}: ${error.message}`)
}

/**
 * Atomically claim the oldest pending job. The update is conditional on the
 * row still being `pending`, so when several workers race for the same job
 * exactly one of them gets a row back; the others move on.
 */
export async function claimNextJob(db: QueueDb, now: Date = new Date()): Promise<BuildJob | null> {
  const { data: candidates, error } = await db
    .from('build_jobs')
    .select('id')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(CLAIM_CANDIDATES)
  if (error) throw dbError('Failed to read pending jobs', error)

  for (const candidate of candidates ?? []) {
    const { data: claimed, error: claimError } = await db
      .from('build_jobs')
      .update({ status: 'running', started_at: now.toISOString() })
      .eq('id', candidate.id)
      .eq('status', 'pending')
      .select()
    if (claimError) throw dbError(`Failed to claim job ${candidate.id}`, claimError)
    if (claimed && claimed.length > 0) return claimed[0] as BuildJob
    // Zero rows: another worker claimed it first. Try the next candidate.
  }

  return null
}

/** Record success. Returns false if the job was no longer `running` (nothing written). */
export async function completeJob(
  db: QueueDb,
  jobId: string,
  result: Record<string, unknown>,
  now: Date = new Date(),
): Promise<boolean> {
  const { data, error } = await db
    .from('build_jobs')
    .update({ status: 'completed', result, error: null, completed_at: now.toISOString() })
    .eq('id', jobId)
    .eq('status', 'running')
    .select('id')
  if (error) throw dbError(`Failed to mark job ${jobId} completed`, error)
  return (data?.length ?? 0) > 0
}

async function resetRoadmapItem(db: QueueDb, roadmapItemId: string): Promise<void> {
  const { error } = await db.from('roadmap_items').update({ build_status: 'approved' }).eq('id', roadmapItemId)
  if (error) throw dbError(`Failed to reset roadmap item ${roadmapItemId}`, error)
}

/**
 * Record failure and release the roadmap item. Returns false if the job was no
 * longer `running`; in that case nothing is written, including the roadmap item.
 */
export async function failJob(
  db: QueueDb,
  job: Pick<BuildJob, 'id' | 'roadmap_item_id'>,
  errorMessage: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { data, error } = await db
    .from('build_jobs')
    .update({ status: 'failed', error: errorMessage, completed_at: now.toISOString() })
    .eq('id', job.id)
    .eq('status', 'running')
    .select('id')
  if (error) throw dbError(`Failed to mark job ${job.id} failed`, error)
  if ((data?.length ?? 0) === 0) return false

  if (job.roadmap_item_id) await resetRoadmapItem(db, job.roadmap_item_id)
  return true
}

/**
 * Deal with jobs left `running` by a worker that crashed.
 *
 * First stall: back to `pending`, tagged with REQUEUE_MARKER. Second stall
 * (marker already present): `failed`, and the roadmap item is released like
 * any other failure. So a job that keeps killing the worker runs at most twice.
 *
 * Every write repeats the "still running, still stale" condition, so the
 * function is safe to run repeatedly and from several workers at once: only
 * one of them changes a given row, and a job that was re-claimed or finished
 * in the meantime is left alone.
 */
export async function recoverStaleJobs(
  db: QueueDb,
  now: Date = new Date(),
): Promise<{ requeued: string[]; failed: string[] }> {
  const cutoff = new Date(now.getTime() - STALE_JOB_THRESHOLD_MS).toISOString()
  const outcome = { requeued: [] as string[], failed: [] as string[] }

  const { data: stale, error } = await db
    .from('build_jobs')
    .select('id, error, roadmap_item_id')
    .eq('status', 'running')
    .lt('started_at', cutoff)
  if (error) throw dbError('Failed to read stale jobs', error)

  for (const job of (stale ?? []) as Array<Pick<BuildJob, 'id' | 'error' | 'roadmap_item_id'>>) {
    const alreadyRequeued = typeof job.error === 'string' && job.error.startsWith(REQUEUE_MARKER)
    const change = alreadyRequeued
      ? { status: 'failed', error: STALLED_TWICE_ERROR, completed_at: now.toISOString() }
      : {
          status: 'pending',
          error: `${REQUEUE_MARKER} Worker stopped responding; re-queued once at ${now.toISOString()}`,
          started_at: null,
        }

    const { data: changed, error: updateError } = await db
      .from('build_jobs')
      .update(change)
      .eq('id', job.id)
      .eq('status', 'running')
      .lt('started_at', cutoff)
      .select('id')
    if (updateError) throw dbError(`Failed to recover stale job ${job.id}`, updateError)
    if ((changed?.length ?? 0) === 0) continue // another worker handled it, or it moved on

    if (alreadyRequeued) {
      outcome.failed.push(job.id)
      if (job.roadmap_item_id) await resetRoadmapItem(db, job.roadmap_item_id)
    } else {
      outcome.requeued.push(job.id)
    }
  }

  return outcome
}

export interface WorkerCycleDeps {
  processJob: (job: BuildJob) => Promise<Record<string, unknown>>
  notifyJobComplete: (jobId: string) => Promise<void>
  now?: () => Date
  log?: Pick<Console, 'log' | 'warn' | 'error'>
}

/** One poll: recover stalled jobs, claim the next one, run it, record the outcome. */
export async function runWorkerCycle(db: QueueDb, deps: WorkerCycleDeps): Promise<void> {
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? console

  try {
    const recovered = await recoverStaleJobs(db, now())
    if (recovered.requeued.length > 0) log.warn(`[worker] Re-queued stalled jobs: ${recovered.requeued.join(', ')}`)
    if (recovered.failed.length > 0) log.warn(`[worker] Failed jobs that stalled twice: ${recovered.failed.join(', ')}`)
  } catch (err) {
    // Recovery is best-effort and idempotent; the next poll tries again.
    log.error('[worker] Stale-job recovery failed:', err)
  }

  const job = await claimNextJob(db, now())
  if (!job) return

  log.log(`[worker] Processing job ${job.id} (${job.job_type}) for project ${job.project_id}`)

  let result: Record<string, unknown>
  try {
    result = await deps.processJob(job)
  } catch (err) {
    const errorMsg = sanitizeErrorMessage(err instanceof Error ? err.message : 'Unknown error')
    log.error(`[worker] Job ${job.id} failed:`, errorMsg)
    const recorded = await failJob(db, job, errorMsg, now())
    if (!recorded) log.warn(`[worker] Job ${job.id} was no longer running; failure not recorded`)
    return
  }

  // Outside the try above on purpose: a failed write here must not be
  // reported as a job failure (the PR may already exist).
  const recorded = await completeJob(db, job.id, result, now())
  if (!recorded) {
    log.warn(`[worker] Job ${job.id} finished but was no longer running; result not recorded`)
    return
  }

  log.log(`[worker] Job ${job.id} completed`)

  // Notify the Next.js app so it can run eager post-processing
  // (project-enrichment, etc.). Non-fatal.
  await deps.notifyJobComplete(job.id)
}
