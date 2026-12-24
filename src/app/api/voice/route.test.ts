import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from '@/lib/projects/testing/fake-supabase'
import { DAILY_VOICE_CAP_PER_PROJECT } from '@/lib/constants/tiers'
import { MAX_VOICE_AUDIO_BYTES } from '@/lib/projects/voice-limits'

const { createAdminClient, transcribeAudio, checkRateLimit } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  transcribeAudio: vi.fn(),
  checkRateLimit: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/ai/transcribe-audio', () => ({ transcribeAudio }))
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit }))
vi.mock('@/lib/constants/signal-weights', () => ({ SIGNAL_WEIGHTS: { voice: 5 } }))

import { POST } from './route'

const PROJECT_ID = '9e26a4c1-92b8-4f65-b306-571b82f35a10'
const ORIGIN = 'https://shipsitself.com'

function form({ projectId = PROJECT_ID, audio = true, transcript, audioBytes }: { projectId?: string; audio?: boolean; transcript?: string; audioBytes?: number } = {}) {
  const data = new FormData()
  data.set('project_id', projectId)
  if (audio) {
    const content = audioBytes === undefined ? 'synthetic audio' : new Uint8Array(audioBytes)
    data.set('audio', new File([content], 'voice.webm', { type: 'audio/webm' }))
  }
  if (transcript !== undefined) data.set('transcript', transcript)
  return data
}

/**
 * `project` is the projects row (null = unknown project). Unless a test says
 * otherwise the project belongs to a Pro org with voice switched on, i.e. the
 * configuration under which the pre-existing behaviour is still expected.
 */
function setup(
  project: Record<string, unknown> | null,
  opts: { tier?: unknown; voiceEnabled?: boolean | null; signals?: Array<Record<string, unknown>>; errors?: Record<string, string> } = {},
) {
  const db = createFakeSupabase(
    {
      projects: project
        ? [{ id: PROJECT_ID, orgs: opts.tier === undefined ? { tier: 'pro' } : opts.tier, ...project }]
        : [],
      project_settings:
        opts.voiceEnabled === null
          ? []
          : [{ project_id: PROJECT_ID, voice_enabled: opts.voiceEnabled ?? true }],
      signals: opts.signals ?? [],
    },
    { errors: opts.errors },
  )
  createAdminClient.mockReturnValue(db)
  checkRateLimit.mockReturnValue({ allowed: true, resetIn: 0 })
  transcribeAudio.mockResolvedValue('synthetic transcript')
  // Live view of the payloads inserted into `signals`.
  const inserted = {
    get length() {
      return db.writes.filter((w) => w.table === 'signals' && w.op === 'insert').length
    },
  }
  return { from: db.from, inserted, db }
}

async function post(body: FormData, origin: string | null = ORIGIN, extraHeaders: Record<string, string> = {}) {
  const headers = new Headers(extraHeaders)
  if (origin !== null) headers.set('origin', origin)
  const formData = vi.fn(async () => body)
  const request = { headers, formData } as unknown as Request
  const response = await POST(request)
  return Object.assign(response, { formDataRead: formData.mock.calls.length > 0 })
}

const ACTIVE = { status: 'active', allowed_domains: [] }
const voiceSignal = (overrides: Record<string, unknown> = {}) => ({
  project_id: PROJECT_ID,
  type: 'voice',
  created_at: new Date().toISOString(),
  ...overrides,
})

describe('compatibility-preserving POST /api/voice variant', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects unknown and inactive projects before transcription', async () => {
    for (const project of [null, { status: 'disabled', allowed_domains: ['shipsitself.com'] }]) {
      const { inserted } = setup(project)
      const response = await post(form())
      expect(response.status).toBe(404)
      expect(transcribeAudio).not.toHaveBeenCalled()
      expect(inserted).toHaveLength(0)
      vi.clearAllMocks()
    }
  })

  it('rejects a forbidden Origin before transcription when domains are configured', async () => {
    const { inserted } = setup({ status: 'active', allowed_domains: ['shipsitself.com'] })
    const response = await post(form(), 'https://attacker.example')
    expect(response.status).toBe(403)
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(inserted).toHaveLength(0)
  })

  it('preserves empty-domain behavior for anonymous widget calls', async () => {
    const { inserted } = setup({ status: 'active', allowed_domains: [] })
    const response = await post(form(), ORIGIN)
    expect(response.status).toBe(201)
    expect(transcribeAudio).toHaveBeenCalledTimes(1)
    expect(inserted).toHaveLength(1)
    expect(await response.json()).toEqual({ id: 'signals-1', transcript: 'synthetic transcript', received: true })
  })

  it('preserves missing-Origin behavior when no domain allowlist is configured', async () => {
    const { inserted } = setup({ status: 'active', allowed_domains: [] })
    const response = await post(form(), null)
    expect(response.status).toBe(201)
    expect(transcribeAudio).toHaveBeenCalledTimes(1)
    expect(inserted).toHaveLength(1)
  })

  it('preserves transcript-only requests without invoking Gemini', async () => {
    const { inserted } = setup({ status: 'active', allowed_domains: ['shipsitself.com'] })
    const response = await post(form({ audio: false, transcript: 'synthetic transcript' }))
    expect(response.status).toBe(201)
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(inserted).toHaveLength(1)
  })
})

describe('POST /api/voice plan enforcement and metering', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects projects whose org plan has no voice companion, for audio and transcript alike', async () => {
    for (const tier of [{ tier: 'free' }, null, { tier: 'enterprise' }]) {
      for (const body of [form(), form({ audio: false, transcript: 'synthetic transcript' })]) {
        const { inserted } = setup(ACTIVE, { tier })
        const response = await post(body)
        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({
          error: 'Voice companion requires Pro plan',
          upgradeRequired: 'pro',
        })
        expect(transcribeAudio).not.toHaveBeenCalled()
        expect(inserted).toHaveLength(0)
      }
    }
  })

  it('rejects projects that have voice switched off or have no settings row', async () => {
    for (const voiceEnabled of [false, null]) {
      const { inserted } = setup(ACTIVE, { voiceEnabled })
      const response = await post(form())
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Voice feedback is not enabled for this project' })
      expect(transcribeAudio).not.toHaveBeenCalled()
      expect(inserted).toHaveLength(0)
    }
  })

  it('rejects audio over the size limit without transcribing it', async () => {
    const { inserted } = setup(ACTIVE)
    const response = await post(form({ audioBytes: MAX_VOICE_AUDIO_BYTES + 1 }))
    expect(response.status).toBe(413)
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(inserted).toHaveLength(0)
  })

  it('accepts audio exactly at the size limit', async () => {
    setup(ACTIVE)
    const response = await post(form({ audioBytes: MAX_VOICE_AUDIO_BYTES }))
    expect(response.status).toBe(201)
    expect(transcribeAudio).toHaveBeenCalledTimes(1)
  })

  it('rejects an oversized request by Content-Length before reading the body', async () => {
    setup(ACTIVE)
    const response = await post(form(), ORIGIN, {
      'content-length': String(MAX_VOICE_AUDIO_BYTES * 3),
    })
    expect(response.status).toBe(413)
    expect(response.formDataRead).toBe(false)
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('enforces the daily per-project voice cap from the signals table', async () => {
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    const noise = [
      // none of these count: other project, other signal type, earlier day
      ...Array.from({ length: 30 }, () => voiceSignal({ project_id: 'another-project' })),
      ...Array.from({ length: 30 }, () => voiceSignal({ type: 'feedback' })),
      ...Array.from({ length: 30 }, () => voiceSignal({ created_at: yesterday })),
    ]

    const under = setup(ACTIVE, {
      signals: [
        ...noise,
        ...Array.from({ length: DAILY_VOICE_CAP_PER_PROJECT - 1 }, () => voiceSignal()),
      ],
    })
    expect((await post(form())).status).toBe(201)
    expect(under.inserted).toHaveLength(1)

    vi.clearAllMocks()
    const atCap = setup(ACTIVE, {
      signals: [
        ...noise,
        ...Array.from({ length: DAILY_VOICE_CAP_PER_PROJECT }, () => voiceSignal()),
      ],
    })
    const response = await post(form())
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: 'Daily voice limit reached for this project',
      limit: DAILY_VOICE_CAP_PER_PROJECT,
    })
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(atCap.inserted).toHaveLength(0)
  })

  it('fails closed when the daily usage cannot be counted', async () => {
    const { inserted } = setup(ACTIVE, { errors: { signals: 'synthetic outage' } })
    const response = await post(form())
    expect(response.status).toBe(503)
    expect(transcribeAudio).not.toHaveBeenCalled()
    expect(inserted).toHaveLength(0)
  })

  it('logs the provider error server-side and returns only a generic message', async () => {
    const { inserted } = setup(ACTIVE)
    const providerError = 'synthetic provider failure: API key AIza-synthetic is invalid for project 123'
    transcribeAudio.mockRejectedValue(new Error(providerError))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await post(form())
    const text = await response.text()

    expect(response.status).toBe(422)
    expect(JSON.parse(text)).toEqual({ error: 'Transcription failed' })
    expect(text).not.toContain('synthetic provider failure')
    expect(text).not.toContain('AIza')
    expect(logged.mock.calls.flat().join(' ')).toContain(providerError)
    expect(inserted).toHaveLength(0)
    logged.mockRestore()
  })
})
