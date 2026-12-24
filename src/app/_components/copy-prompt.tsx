'use client'

import { useState } from 'react'
import { trackEvent } from '@/lib/analytics'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://shipsitself.com'
const ONE_LINER = `Read ${APP_URL}/setup and follow the instructions to set up Ships Itself`

/** Copies text, falling back to a hidden textarea where the async clipboard API is unavailable. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}

const COPY_BUTTON_CLASS =
  'absolute top-2 right-2 z-10 inline-flex min-h-8 items-center rounded-md px-3 text-xs font-semibold transition-colors hover:bg-white/25 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#6ee7b7]'

export function AgentOneLiner() {
  const [copied, setCopied] = useState(false)

  return (
    <div className="relative">
      <button
        type="button"
        onClick={async () => {
          if (!(await copyText(ONE_LINER))) return
          trackEvent('agent_prompt_copied', { surface: 'hero' })
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        }}
        aria-label={copied ? 'Copied to clipboard' : 'Copy setup prompt'}
        className={COPY_BUTTON_CLASS}
        style={{
          backgroundColor: copied ? 'rgba(5,150,105,0.3)' : 'rgba(255,255,255,0.15)',
          color: copied ? '#6ee7b7' : '#cbd5e1',
        }}
      >
        <span aria-live="polite">{copied ? 'Copied!' : 'Copy'}</span>
      </button>
      <pre
        className="bg-[#1a1a2e] rounded-lg p-3.5 pr-20 font-mono text-[13px] leading-relaxed text-left whitespace-pre-wrap break-words"
        style={{ color: '#a5f3c4', margin: 0 }}
      >
        {ONE_LINER}
      </pre>
    </div>
  )
}

const PROMPT = `Set up Ships Itself for this project. Get my GitHub token with "gh auth token", then call POST ${APP_URL}/api/cli/init with Authorization: Bearer GITHUB_TOKEN and body: {"repo_url": "THIS_REPO_URL", "site_url": "PRODUCTION_URL"}. Open the dashboard_url from the response.`

export function CopyPrompt() {
  const [copied, setCopied] = useState(false)

  return (
    <div className="rounded-[16px] border-2 p-6 text-center" style={{ borderColor: '#0d9488', backgroundColor: '#faf8f5' }}>
      <p className="text-sm font-semibold mb-3" style={{ color: '#1a1a2e' }}>
        Paste into your coding agent
      </p>
      <div className="relative">
        <button
          type="button"
          onClick={async () => {
            if (!(await copyText(PROMPT))) return
            trackEvent('agent_prompt_copied', { surface: 'agent_setup' })
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
          }}
          aria-label={copied ? 'Copied to clipboard' : 'Copy setup prompt'}
          className={COPY_BUTTON_CLASS}
          style={{
            backgroundColor: copied ? 'rgba(5,150,105,0.3)' : 'rgba(255,255,255,0.15)',
            color: copied ? '#6ee7b7' : '#cbd5e1',
          }}
        >
          <span aria-live="polite">{copied ? 'Copied!' : 'Copy'}</span>
        </button>
        <pre
          className="bg-[#1a1a2e] rounded-xl p-4 pr-20 font-mono text-xs leading-relaxed text-left whitespace-pre-wrap break-words"
          style={{ color: '#a5f3c4', margin: 0 }}
        >
          {PROMPT}
        </pre>
      </div>
      <ol className="text-left mt-4 space-y-1 text-xs" style={{ color: '#6b6560' }}>
        <li><span className="font-semibold" style={{ color: '#0d9488' }}>1.</span> Paste the prompt above into Claude Code, Cursor, or Codex</li>
        <li><span className="font-semibold" style={{ color: '#0d9488' }}>2.</span> Your agent creates the project and opens your dashboard</li>
        <li><span className="font-semibold" style={{ color: '#0d9488' }}>3.</span> Your roadmap populates within minutes</li>
      </ol>
    </div>
  )
}
