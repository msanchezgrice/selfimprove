import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { SIGNAL_WEIGHTS } from '@/lib/constants/signal-weights'
import { transcribeAudio } from '@/lib/ai/transcribe-audio'
import { checkRateLimit } from '@/lib/rate-limit'
import { isAllowedOriginDomain } from '@/lib/validate-url'
import { canUseVoice } from '@/lib/stripe/tier-enforcement'
import { DAILY_VOICE_CAP_PER_PROJECT } from '@/lib/constants/tiers'
import { tierFromOrgEmbed } from '@/lib/projects/org-tier'
import {
  MAX_VOICE_AUDIO_BYTES,
  MAX_VOICE_REQUEST_BYTES,
} from '@/lib/projects/voice-limits'

const TOO_LARGE = {
  error: `Recording is too large (max ${MAX_VOICE_AUDIO_BYTES / (1024 * 1024)} MB)`,
}

export async function POST(request: Request) {
  // Refuse obviously oversized uploads before buffering the multipart body.
  const declaredLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_VOICE_REQUEST_BYTES) {
    return NextResponse.json(TOO_LARGE, { status: 413 })
  }

  const formData = await request.formData()
  const projectId = formData.get('project_id') as string
  const audioFile = formData.get('audio') as File | null
  let transcript = formData.get('transcript') as string | null

  if (!projectId) {
    return NextResponse.json(
      { error: 'Missing project_id' },
      { status: 400 },
    )
  }

  // Rate limit: 20 requests per hour per project
  const { allowed, resetIn } = checkRateLimit(
    `voice:${projectId}`, 20, 60 * 60 * 1000
  )
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded', retry_after_ms: resetIn },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(resetIn / 1000)) } }
    )
  }

  if (!audioFile && !transcript) {
    return NextResponse.json(
      { error: 'No audio or transcript provided' },
      { status: 400 },
    )
  }

  // Content-Length can be absent or wrong, so check the parsed file as well.
  if (audioFile && audioFile.size > MAX_VOICE_AUDIO_BYTES) {
    return NextResponse.json(TOO_LARGE, { status: 413 })
  }

  const supabase = createAdminClient()

  // Verify project exists and get allowed domains + org tier
  const { data: project } = await supabase
    .from('projects')
    .select('id, status, allowed_domains, orgs(tier)')
    .eq('id', projectId)
    .single()

  if (!project || project.status !== 'active') {
    return NextResponse.json(
      { error: 'Project not found' },
      { status: 404 },
    )
  }

  // Validate origin against allowed domains
  const origin = request.headers.get('origin')
  const allowedDomains: string[] = project.allowed_domains || []
  if (!isAllowedOriginDomain(origin, allowedDomains)) {
    return NextResponse.json({ error: 'Domain not allowed' }, { status: 403 })
  }

  // Voice is a paid feature: the project id is public, so the org's plan (not
  // the caller) decides whether this endpoint may spend transcription budget.
  const tierCheck = canUseVoice(tierFromOrgEmbed(project.orgs))
  if (!tierCheck.allowed) {
    return NextResponse.json(
      { error: tierCheck.reason, upgradeRequired: tierCheck.upgradeRequired },
      { status: 403 },
    )
  }

  // Honour the project's own voice switch (same flag the widget config serves)
  const { data: settings } = await supabase
    .from('project_settings')
    .select('voice_enabled')
    .eq('project_id', projectId)
    .maybeSingle()

  if (settings?.voice_enabled !== true) {
    return NextResponse.json(
      { error: 'Voice feedback is not enabled for this project' },
      { status: 403 },
    )
  }

  // Durable daily cap per project, counted from stored voice signals. The
  // in-memory rate limit above resets per server instance; this does not.
  const startOfDay = new Date()
  startOfDay.setUTCHours(0, 0, 0, 0)
  const { count: voiceToday, error: countError } = await supabase
    .from('signals')
    .select('id', { count: 'exact', head: true })
    .eq('project_id', projectId)
    .eq('type', 'voice')
    .gte('created_at', startOfDay.toISOString())

  if (countError || voiceToday === null) {
    return NextResponse.json(
      { error: 'Voice feedback is temporarily unavailable' },
      { status: 503 },
    )
  }
  if (voiceToday >= DAILY_VOICE_CAP_PER_PROJECT) {
    return NextResponse.json(
      {
        error: 'Daily voice limit reached for this project',
        limit: DAILY_VOICE_CAP_PER_PROJECT,
      },
      { status: 429 },
    )
  }

  // If audio file provided, transcribe it via Gemini
  if (audioFile && !transcript) {
    try {
      const buffer = await audioFile.arrayBuffer()
      if (buffer.byteLength === 0) {
        return NextResponse.json(
          { error: 'Empty audio file' },
          { status: 400 },
        )
      }
      transcript = await transcribeAudio(buffer, audioFile.type || 'audio/webm')
    } catch (err) {
      // Provider errors can carry keys, quota and project details: log them
      // here, return only a generic message to the (anonymous) caller.
      console.error('[voice] Transcription failed:', err instanceof Error ? err.message : err)
      return NextResponse.json(
        { error: 'Transcription failed' },
        { status: 422 },
      )
    }
  }

  if (!transcript) {
    return NextResponse.json(
      { error: 'No audio or transcript provided' },
      { status: 400 },
    )
  }

  const { data: signal, error } = await supabase
    .from('signals')
    .insert({
      project_id: projectId,
      type: 'voice' as const,
      content: transcript,
      metadata: {
        page_url: formData.get('page_url') || '',
        page_title: formData.get('page_title') || '',
        viewport: formData.get('viewport') || '',
        source: 'voice_companion',
      },
      weight: SIGNAL_WEIGHTS.voice,
    })
    .select('id')
    .single()

  if (error) {
    return NextResponse.json(
      { error: 'Failed to save voice signal' },
      { status: 500 },
    )
  }

  const corsHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (origin) {
    corsHeaders['Access-Control-Allow-Origin'] = origin
  }

  return new NextResponse(
    JSON.stringify({ id: signal.id, transcript, received: true }),
    {
      status: 201,
      headers: corsHeaders,
    },
  )
}

export async function OPTIONS(request: Request) {
  const origin = request.headers.get('origin')
  if (!origin) {
    return new NextResponse(null, { status: 204 })
  }
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  })
}
