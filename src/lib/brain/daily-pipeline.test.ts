import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  generateRoadmap,
  generatePRD,
  applyColdStartCluster,
  dedupHistoricalItems,
  expireStaleAnomalies,
  rerankProjectRoadmap,
} = vi.hoisted(() => ({
  generateRoadmap: vi.fn(),
  generatePRD: vi.fn(),
  applyColdStartCluster: vi.fn(),
  dedupHistoricalItems: vi.fn(),
  expireStaleAnomalies: vi.fn(),
  rerankProjectRoadmap: vi.fn(),
}))

vi.mock('@/lib/ai/generate-roadmap', () => ({ generateRoadmap }))
vi.mock('@/lib/ai/generate-prd', () => ({ generatePRD }))
vi.mock('./cold-start-cluster', () => ({ applyColdStartCluster }))
vi.mock('./dedup-items', () => ({ dedupHistoricalItems }))
vi.mock('./expire-anomalies', () => ({ expireStaleAnomalies }))
vi.mock('./rerank', () => ({ rerankProjectRoadmap }))
vi.mock('./funnel-rollup', () => ({ rollupProjectFunnel: vi.fn() }))
vi.mock('./register-insights', () => ({ registerPostHogInsights: vi.fn() }))
vi.mock('./posthog-alerts', () => ({ ensureBottomFunnelAlerts: vi.fn() }))

import { runDailyPipeline } from './daily-pipeline'

function makeMockSupabase(needsPrdRows: Array<{ id: string }> = []) {
  let limitSeen: number | null = null
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {}
    const returnChain = () => chain
    chain.select = vi.fn((_cols?: string, opts?: { count?: string; head?: boolean }) => {
      if (opts?.head) {
        return {
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              in: vi.fn(async () => ({ count: 0 })),
            })),
            gte: vi.fn(async () => ({ count: 0 })),
          })),
        }
      }
      return chain
    })
    chain.eq = vi.fn(returnChain)
    chain.in = vi.fn(returnChain)
    chain.is = vi.fn(returnChain)
    chain.lt = vi.fn(returnChain)
    chain.order = vi.fn(returnChain)
    chain.limit = vi.fn((n: number) => {
      if (table === 'roadmap_items') {
        limitSeen = n
        return Promise.resolve({ data: needsPrdRows.slice(0, n) })
      }
      return chain
    })
    chain.maybeSingle = vi.fn(async () => ({ data: null }))
    return chain
  })

  return {
    supabase: { from } as unknown as Parameters<typeof runDailyPipeline>[0],
    getLimitSeen: () => limitSeen,
  }
}

describe('runDailyPipeline deadline & prdLimit controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    generateRoadmap.mockResolvedValue({ generationId: 'gen-1', items: [] })
    generatePRD.mockResolvedValue({ prd: {}, generated: true })
    applyColdStartCluster.mockResolvedValue({})
    dedupHistoricalItems.mockResolvedValue({})
    expireStaleAnomalies.mockResolvedValue({})
    rerankProjectRoadmap.mockResolvedValue({})
  })

  it('respects prdLimit and stops PRD backfill cleanly when deadlineMs expires', async () => {
    const { supabase, getLimitSeen } = makeMockSupabase([
      { id: 'item-1' },
      { id: 'item-2' },
      { id: 'item-3' },
    ])

    let now = 1_000_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    generatePRD.mockImplementation(async () => {
      now += 60_000
      return { ok: true }
    })

    const res = await runDailyPipeline(supabase, 'proj-1', {
      prdLimit: 2,
      deadlineMs: 1_050_000,
    })

    spy.mockRestore()
    expect(getLimitSeen()).toBe(2)
    expect(generateRoadmap).toHaveBeenCalledTimes(1)
    expect(generatePRD).toHaveBeenCalledTimes(1)
    expect(generatePRD).toHaveBeenCalledWith('item-1')
    expect(res.steps.prdBackfill).toMatchObject({
      attempted: 2,
      generated: 1,
      skippedByDeadline: true,
    })
  })

  it('skips both synthesis and PRD backfill when deadlineMs is already past', async () => {
    const { supabase } = makeMockSupabase([{ id: 'item-1' }])
    const res = await runDailyPipeline(supabase, 'proj-1', {
      deadlineMs: Date.now() - 1_000,
    })

    expect(generateRoadmap).not.toHaveBeenCalled()
    expect(generatePRD).not.toHaveBeenCalled()
    expect(res.steps.synthesis).toEqual({ skipped: 'deadline' })
    expect(res.steps.prdBackfill).toMatchObject({
      attempted: 0,
      generated: 0,
      skippedByDeadline: true,
    })
  })
})
