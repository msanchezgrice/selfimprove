import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { send, getUserById } = vi.hoisted(() => ({ send: vi.fn(), getUserById: vi.fn() }))

vi.mock('resend', () => ({
  Resend: vi.fn().mockImplementation(function () {
    return { emails: { send } }
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ auth: { admin: { getUserById } } }),
}))

import {
  CONNECT_REMINDER_DAYS,
  connectReminderIdempotencyKey,
  decideConnectReminder,
  sendConnectReminder,
} from './notifications'

const DAY = 24 * 60 * 60 * 1000
const nothingConnected = { widget_enabled: false, posthog_api_key: null, sentry_dsn: null }

function decideAt(now: Date, createdAt: string, overrides: Record<string, unknown> = {}) {
  return decideConnectReminder({
    createdAt,
    now,
    tier: 'pro',
    repoUrl: null,
    settings: nothingConnected,
    ...overrides,
  })
}

describe('decideConnectReminder — when', () => {
  it('reminds only on the day the project turns 3 days old and again at 7 days', () => {
    const createdAt = '2026-03-01T15:30:00Z'
    const sentOn: number[] = []
    for (let day = 0; day <= 60; day++) {
      const now = new Date(Date.parse('2026-03-01T09:00:00Z') + day * DAY)
      if (decideAt(now, createdAt).send) sentOn.push(day)
    }
    expect(sentOn).toEqual([3, 7])
    expect([...CONNECT_REMINDER_DAYS]).toEqual([3, 7])
  })

  it('does not email a long-incomplete project every day (the original bug)', () => {
    const createdAt = '2025-01-01T00:00:00Z'
    for (let day = 0; day < 30; day++) {
      const now = new Date(Date.parse('2026-03-01T09:00:00Z') + day * DAY)
      expect(decideAt(now, createdAt).send).toBe(false)
    }
  })

  it('gives the same answer at any time within a UTC day, so cron jitter cannot double-fire or skip', () => {
    const createdAt = '2026-03-01T23:59:59Z'
    for (const time of ['00:00:00', '08:59:58', '09:00:00', '09:00:03', '23:59:59']) {
      expect(decideAt(new Date(`2026-03-04T${time}Z`), createdAt)).toMatchObject({ send: true, day: 3 })
      expect(decideAt(new Date(`2026-03-05T${time}Z`), createdAt).send).toBe(false)
    }
  })

  it('fires each window exactly once for a daily cron whose start time drifts', () => {
    // 09:00 UTC ± up to 10 minutes, for projects created at awkward times.
    const drift = [0, 7, -9, 3, -4, 10, -10, 1, 6, -2]
    for (const createdAt of [
      '2026-03-01T00:00:00Z',
      '2026-03-01T08:59:59Z',
      '2026-03-01T09:00:00Z',
      '2026-03-01T09:00:01Z',
      '2026-03-01T23:59:59Z',
    ]) {
      const days: Array<number | null> = []
      for (let i = 0; i < 30; i++) {
        const now = new Date(
          Date.parse('2026-03-01T09:00:00Z') + i * DAY + drift[i % drift.length] * 60_000,
        )
        const decision = decideAt(now, createdAt)
        if (decision.send) days.push(decision.day)
      }
      expect(days).toEqual([3, 7])
    }
  })

  it('does not catch up after a missed run', () => {
    const createdAt = '2026-03-01T12:00:00Z'
    // Day 3 run never happened; day 4 must stay silent, day 7 still fires.
    expect(decideAt(new Date('2026-03-05T09:00:00Z'), createdAt).send).toBe(false)
    expect(decideAt(new Date('2026-03-08T09:00:00Z'), createdAt)).toMatchObject({ send: true, day: 7 })
  })

  it('never sends for an unparseable or future creation date', () => {
    const now = new Date('2026-03-04T09:00:00Z')
    expect(decideAt(now, 'not-a-date').send).toBe(false)
    expect(decideAt(now, '2026-03-07T09:00:00Z').send).toBe(false)
  })
})

describe('decideConnectReminder — what', () => {
  const now = new Date('2026-03-04T09:00:00Z')
  const createdAt = '2026-03-01T10:00:00Z'

  it('lists every missing step for a paid org', () => {
    expect(decideAt(now, createdAt, { tier: 'pro' })).toEqual({
      send: true,
      day: 3,
      missing: ['repo', 'widget', 'posthog', 'sentry'],
    })
    expect(decideAt(now, createdAt, { tier: 'autonomous' }).missing).toEqual([
      'repo',
      'widget',
      'posthog',
      'sentry',
    ])
  })

  it('does not nag free orgs about Pro-only integrations', () => {
    expect(decideAt(now, createdAt, { tier: 'free' })).toEqual({
      send: true,
      day: 3,
      missing: ['repo', 'widget'],
    })
  })

  it('sends nothing to a free org that has done everything its plan allows', () => {
    expect(
      decideAt(now, createdAt, {
        tier: 'free',
        repoUrl: 'https://github.com/acme/app',
        settings: { widget_enabled: true, posthog_api_key: null, sentry_dsn: null },
      }),
    ).toMatchObject({ send: false, missing: [] })
  })

  it('treats an unknown or missing tier as free', () => {
    expect(decideAt(now, createdAt, { tier: null }).missing).toEqual(['repo', 'widget'])
    expect(decideAt(now, createdAt, { tier: 'enterprise-legacy' }).missing).toEqual(['repo', 'widget'])
  })

  it('only lists what is actually missing', () => {
    expect(
      decideAt(now, createdAt, {
        tier: 'pro',
        repoUrl: 'https://github.com/acme/app',
        settings: { widget_enabled: true, posthog_api_key: 'phc_x', sentry_dsn: null },
      }),
    ).toEqual({ send: true, day: 3, missing: ['sentry'] })
  })

  it('sends nothing when setup is complete', () => {
    expect(
      decideAt(now, createdAt, {
        tier: 'pro',
        repoUrl: 'https://github.com/acme/app',
        settings: { widget_enabled: true, posthog_api_key: 'phc_x', sentry_dsn: 'https://dsn' },
      }).send,
    ).toBe(false)
  })

  it('treats a missing settings row as nothing configured', () => {
    expect(decideAt(now, createdAt, { tier: 'free', settings: null }).missing).toEqual(['repo', 'widget'])
  })
})

describe('sendConnectReminder', () => {
  const env = { key: process.env.RESEND_API_KEY, from: process.env.RESEND_FROM_EMAIL }

  beforeEach(() => {
    send.mockReset()
    send.mockResolvedValue({ data: { id: 'email_1' }, error: null })
    getUserById.mockReset()
    getUserById.mockResolvedValue({
      data: { user: { email: 'owner@example.com', user_metadata: {} } },
    })
    process.env.RESEND_API_KEY = 're_test'
    process.env.RESEND_FROM_EMAIL = 'hello@example.com'
  })

  afterEach(() => {
    if (env.key === undefined) delete process.env.RESEND_API_KEY
    else process.env.RESEND_API_KEY = env.key
    if (env.from === undefined) delete process.env.RESEND_FROM_EMAIL
    else process.env.RESEND_FROM_EMAIL = env.from
  })

  it('passes a per-project, per-window idempotency key so a duplicate cron run cannot resend', async () => {
    const idempotencyKey = connectReminderIdempotencyKey('proj_1', 3)
    await sendConnectReminder('user_1', 'org_1', ['repo'], { idempotencyKey })

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toMatchObject({
      to: 'owner@example.com',
      subject: 'Complete your Ships Itself setup',
    })
    expect(send.mock.calls[0][1]).toEqual({ idempotencyKey })
  })

  it('builds a stable key that differs per project and per window', () => {
    expect(connectReminderIdempotencyKey('proj_1', 3)).toBe(connectReminderIdempotencyKey('proj_1', 3))
    expect(connectReminderIdempotencyKey('proj_1', 3)).not.toBe(connectReminderIdempotencyKey('proj_1', 7))
    expect(connectReminderIdempotencyKey('proj_1', 3)).not.toBe(connectReminderIdempotencyKey('proj_2', 3))
  })

  it('still sends without options (existing call shape)', async () => {
    await sendConnectReminder('user_1', 'org_1', ['widget'])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][1]).toBeUndefined()
  })
})
