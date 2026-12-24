# Wave 12 — P0 audit and QA fixes

Branch `feat/w12-p0-fixes-polish`. Scope: billing, worker, API authorisation, LLM calls, crons, dependencies, and the three live QA bugs.

## Do these by hand after merging

1. **Apply `supabase/migrations/00016_lock_org_billing_columns.sql` to production.** Until it is applied, any signed-in user can set their own org to a paid tier with one REST call. Deploy the app code first, then run the migration; the file ends with a query that lists orgs that may already have done this.
2. **Deploy every worker machine together.** An old worker's 35-minute reset would requeue jobs a new worker is still running.
3. **Check the Stripe seller name.** The name on Checkout, receipts and card statements comes from the Stripe account's public business name and statement descriptor, not from code. Confirm both read "Ships Itself".
4. **Run one CLI init on staging as a GitHub-sign-in user.** The account-matching fix depends on Supabase returning `identities` for that user; this was only tested against a fake.

## Results

| Check | Before | After |
|---|---|---|
| `npm audit` (app) | 63 (5 critical, 25 high) | 0 |
| `npm audit` (worker) | 2 (1 high) | 0 |
| `vitest run` | 282 passed, 6 failed | 648 passed, 0 failed (71 files) |
| `tsc --noEmit` (app and worker) | clean | clean |
| `eslint .` | 16 errors | 0 errors (16 warnings) |
| `next build` | — | passes |

Dependency changes: `next` 16.3.6 → 16.5.3 (fixes the critical advisories), `@anthropic-ai/sdk` 0.86 → 0.137. The SDK stays on 0.x on purpose: 1.0 defaults to an API version that rejects `temperature` and forced `tool_choice`, both of which `callClaude` sends. Model IDs in the repo are all current, so none were changed.

## P0 findings and fixes

### Billing

- **Any member could give their org a paid plan.** The `orgs` update policy limited rows, not columns, so `tier` and the Stripe ids were writable with the public anon key. Migration 00016 revokes UPDATE on `orgs` from `authenticated` and `anon` and fails loudly if a billing column is still writable. Checkout now stores the Stripe customer id with the service role, after the membership check.
- **Plan changes in the Billing Portal were ignored.** Tier came from `metadata.tier`, which is written once at checkout. It now comes from the subscribed price id, with metadata as a fallback (`src/lib/stripe/subscription-state.ts`).
- **Webhooks were not replay-safe or order-safe.** A retried `checkout.session.completed` could re-grant a cancelled plan, and a stale event could downgrade a paying org. All three handled events now re-read the subscription from Stripe and write with a compare-and-set (`src/lib/stripe/sync-subscription.ts`). An event for a subscription the org is not linked to is ignored, so a comped org is never downgraded by an old event.
- **A past-due subscription unlinked the org,** which let the customer buy a second subscription. The link is now kept for every status except `canceled` and `incomplete_expired`, and checkout also asks Stripe directly before creating a session.

### Worker

- **Auto-PRs committed worker files into customer repos:** `.selfimprove-prompt.txt`, and a `CLAUDE.md` that overwrote the customer's own. Nothing is written into the clone any more; constraints go through `--append-system-prompt`, and the commit is refused if either file would be newly added.
- **Customer repo configuration ran inside the worker.** In `-p` mode Claude Code skips the trust prompt and loads the repo's `.claude/settings.json`, whose hooks are shell commands. The worker now passes `--setting-sources user --strict-mcp-config`. Side effect: the repo's `CLAUDE.md` may no longer load automatically, so the system prompt tells Claude to read it.
- **Files written during the run could execute in the worker's own git commands,** which have the service-role key in their environment. A test with a real repository shows planted hooks and filter drivers do run today. `.git/config` is now restored after the run and later git commands use `core.hooksPath=/dev/null`.
- **The GitHub token sat in `.git/config`** where the run could read it. The remote is reset to a tokenless URL after cloning; push uses the token on the command line only.
- **The Claude process inherited every worker secret.** Its environment now drops the service-role key, token-encryption key, cron and webhook secrets.
- **Two workers could run the same job.** Claiming is now a conditional update (`status = 'pending'`), and completion and failure writes are conditional on `status = 'running'`.
- **A crashing job was requeued forever, and a healthy long job could be requeued mid-run** (35-minute threshold against a 60-minute worst case). A stalled job is requeued once, then failed. The threshold is 75 minutes against a 57-minute worst case, and a test fails if that margin shrinks.

### API authorisation

- **GitHub webhook wrote across tenants.** Roadmap items were matched on PR number alone. They are now matched on PR number and the project's repository.
- **`/api/roadmap/[id]/github-issue` had no ownership check** before using the service role. It now returns 404 for items outside the caller's orgs.
- **Free orgs could queue AI builds,** and nothing stopped duplicate builds. `checkAutoImplementGate` enforces plan, one active build per item, and the daily cap on both the Build button and approve-time auto-implement.
- **`POST /api/projects` wrote the request's `settings` object straight to the database** and never enforced the project limit. Settings now pass the existing allowlist; the limit is enforced there and in CLI init.
- **`/api/voice` was open to every plan and unmetered.** It now requires a plan with voice, honours the project's voice switch, caps uploads at 4 MB and 20 recordings per project per day, and no longer returns provider error text.
- **CLI init matched accounts on user-editable metadata,** so a forged profile could capture another user's token. Matching now uses the GitHub numeric id on the server-managed identity.

## P1 findings and fixes

- **Stripe webhook errors.** A missing webhook secret returned 400 "Invalid signature" for every real event; it now returns 500 and logs. Handler errors return 500 so Stripe retries. Database lookup errors are no longer treated as "no such org".
- **Stripe checkout and portal.** Customer creation uses an idempotency key. Stripe failures return a generic 502 and log the detail.
- **Worker retries.** One retry, only for overload, rate-limit and connection errors, inside a single 30-minute budget. Timeouts and auth errors are not retried. Output buffer raised from 1 MB to 32 MB. Stored errors no longer contain the whole prompt.
- **PR base branch** was hard-coded to `main`; it is now read from the clone.
- **LLM calls had no timeout,** so one slow call could consume a 300-second function. `callClaude` now has a 200-second budget shared across retries (260 seconds for the two 16k-token generations), typed errors, and refusal handling.
- **Setup reminder email was sent every day forever.** It is now sent on day 3 and day 7 only, with an idempotency key.
- **GitHub issue import duplicated signals** on every run after the first. Dedupe now keys on issue number and URL.
- **SSRF through redirects.** Site fetches validated only the first URL. `fetchPublicUrl` validates every hop, caps redirects, size and time.
- **PostHog client** accepted any host and leaked upstream response bodies into error messages. The host must be public https; errors carry the status only.
- **Six tests were already failing on `main`.** Three had wrong fixtures. Three exposed real defects in `src/lib/brain/funnel.ts`, fixed in the implementation: upstream-event inference never matched its own documented example, and a mild trend was scored more severe than a hard drop.

## QA bugs

- **Personal GitHub handle.** Removed from the README, docs and handoff notes. `src/brand-privacy.test.ts` fails the suite if the handle or personal name appears in app source, public assets, worker, migrations, docs or the built bundle.
- **Feedback pill over content.** Reproduced on mobile (it covered the setup snippet). The floating pill is hidden below 640 px, where a "Feedback" link in the footer opens the same panel. On wider screens it steps aside whenever it would sit on text, a control, code or an image, and while a modal is open. The desktop pricing overlap at 1440×900 did not reproduce: the cards end at x=1208 and the pill starts at x=1310.
- **Mobile menu over the hero.** Reproduced. The menu is now a modal sheet rendered at `<body>`, over a `bg-black/60 backdrop-blur-sm` backdrop, with scroll lock, focus trap, Escape and backdrop-click to close, and focus returned to the toggle.
- **Polish.** Secondary text colour darkened from 3.4:1 to 5.4:1 contrast across the app; visible focus rings; the hero headline no longer orphans its last word; larger copy buttons; trial terms under each pricing button; `/setup` gained a header and a browser sign-up route.

Verified in a browser against the production build at 1440×900 and 390×844 on eight public pages, at every scroll position, plus four in-between sizes: no pill overlap, no horizontal overflow, no cookie or consent banner, no handle in any page's HTML.

## Open decisions

- **Root `CLAUDE.md` and `.selfimprove-prompt.txt` in this repo are leaked worker files** from the scaffolding bug above. They tell every coding agent not to install or build. Recommend deleting both; left in place here because one is an instruction file.
- **The repository lives under a personal account** and `.github/CODEOWNERS` names it; past commits carry a personal author name. Code cannot fix either. Transferring the repo to a brand organisation would.
- **Member-writable tables.** `project_settings` and `projects` can still be written from the browser under RLS, so the API-side settings allowlist and project limit can be bypassed with direct REST calls. They need the same column-level treatment as `orgs`.
- **The daily build cap does not bind.** It counts `shipped_changes`, which the build pipeline never writes. It should count implement jobs.
- **Stronger worker isolation.** The Claude process runs as the same user as the worker, so the measures above reduce exposure and do not remove it. Running it as a separate user or one machine per job would.
- **No worker health check.** The worker has no HTTP endpoint and Fly has no check configured; a hung worker is only noticed through stalled jobs.
- **Schema drift.** `build_jobs` and two `org_members` columns exist in production with no migration in the repo.

## Not verified

- The worker changes were tested against fakes and a real local git repository, not against the pinned Claude Code CLI, GitHub or Supabase.
- Migration 00016 has not been run against any database.
- Dashboard and onboarding screens need a signed-in session and a database, so they were type-checked and linted but not viewed. Three components there were refactored to clear lint errors (`roadmap-view.tsx`, `sidebar.tsx`, `step-configure-ai.tsx`); click through them once before release.
