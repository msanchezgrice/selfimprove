import type { Metadata } from 'next'
import Link from 'next/link'

import { LOGIN_URL } from '@/lib/app-routes'
import { getSiteUrl } from '@/lib/site-config'

export const metadata: Metadata = {
  title: 'Agent Setup Instructions',
  description: 'Connect your repository and site to Ships Itself from Claude Code, Cursor, or Codex.',
  alternates: { canonical: '/setup' },
}

/**
 * This page is read by coding agents ("Read <site>/setup and follow the
 * instructions"), so the instructions stay a single plain-text <pre> block.
 * The surrounding frame is only there so a human who lands here knows what
 * they are looking at and where to go instead.
 */
const SETUP_INSTRUCTIONS = `# Ships Itself Setup Instructions

Set up Ships Itself for this project by following these steps:

## Step 1: Get your GitHub token
Run: gh auth token

## Step 2: Create the project
curl -X POST ${getSiteUrl()}/api/cli/init \\
  -H "Authorization: Bearer YOUR_GITHUB_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"repo_url": "YOUR_REPO_URL", "site_url": "YOUR_SITE_URL"}'

Replace YOUR_GITHUB_TOKEN with the output from step 1.
Replace YOUR_REPO_URL with this repo's GitHub URL (run: git remote get-url origin).
Replace YOUR_SITE_URL with the production URL if you have one, or omit it.

## Step 3: Open the dashboard
The API response includes a "dashboard_url" field. Open it in the browser.
Your AI-generated product roadmap will populate within minutes.

## What happens
- Ships Itself creates your account (or links to existing)
- Scans your codebase for bugs, security issues, performance problems
- Imports your GitHub issues as signals
- Generates a prioritized product roadmap with PRDs
- You manage everything from the web dashboard
`

export default function SetupPage() {
  return (
    <div className="min-h-screen bg-[#faf8f5]">
      <header className="border-b border-[#e8e4de] bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-5 py-4 sm:px-6">
          <Link href="/" className="text-lg font-bold tracking-tight text-[#1a1a2e] no-underline">
            Ships <span className="text-[#0d9488]">Itself</span>
          </Link>
          <Link
            href={LOGIN_URL}
            className="rounded-lg bg-[#0d9488] px-4 py-2 text-sm font-semibold text-white no-underline transition-colors hover:bg-[#0f766e]"
          >
            Set up in the browser
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-10 sm:px-6 sm:py-14">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#0d9488]">For coding agents</p>
        <p className="mt-2 max-w-xl text-sm leading-6 text-[#6b6560]">
          These instructions are written for Claude Code, Cursor, or Codex. Point your agent at this page and it
          will connect the project for you.
        </p>

        <pre className="mt-6 whitespace-pre-wrap break-words rounded-2xl border border-[#e8e4de] bg-white p-5 font-mono text-[13px] leading-[1.75] text-[#1a1a2e] shadow-[0_1px_2px_rgba(26,26,46,0.04)] sm:p-7 sm:text-sm">
          {SETUP_INSTRUCTIONS}
        </pre>
      </main>
    </div>
  )
}
